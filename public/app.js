import { createRtcReceiver } from './rtc-receiver.js';

const apiOrigin = document.querySelector('meta[name="watch-api-origin"]')?.content ?? '';

const statusLabels = {
  queued: '等待导入',
  downloading: '正在下载',
  preparing: '正在处理视频',
  ready: '视频已就绪',
  playing: '正在播放',
  paused: '已暂停',
  parking: '正在停播并保存进度…',
  parked: '稍后续播',
  publishing: '正在发布视频',
  'media-expired': '视频资源已过期',
  failed: '导入失败',
  ended: '房主已结束这场放映。',
  ending: '正在结束房间…',
  'end-unconfirmed': '房间已关闭访问，尚无法确认播放器已停止。',
  finished: '已播完。',
  expired: '房间已过期',
  'room-expired': '此房间的续播期限已过。',
  'playback-failed': '本场播放中断。',
  missing: '找不到房间。',
  unauthorized: '请使用此房间的管理链接或观看链接。',
  occupied: '此席位正在另一台设备或标签页使用。',
  superseded: '此席位已在另一个页面打开。',
};

async function requestHeaders(path, body, headers, signal) {
  try {
    const deadline = AbortSignal.timeout(12_000);
    return await fetch(apiOrigin + path, {
      credentials: 'omit',
      headers,
      // A sent Pause must survive full-document Room navigation.
      keepalive: ['pause', 'hidden'].includes(body?.action),
      ...(body !== undefined && {
        method: 'POST', body: JSON.stringify(body),
      }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  } catch {
    throw new Error('暂时无法连接服务，请检查网络后重试。');
  }
}

async function readResponse(response) {
  if (response.ok) return response.status === 204 ? null : response.json();
  const payload = await response.json().catch(() => null);
  if (response.status === 409 && payload?.playbackConflict) return payload;
  const message = payload?.error?.message;
  const error = new Error(message || '请求失败，请稍后重试。');
  error.status = response.status;
  error.occupied = payload?.occupied === true;
  if (error.occupied && ['host', 'guest'].includes(payload.role)) error.seatRole = payload.role;
  throw error;
}

function rtcActive(state) {
  return state?.phase === 'playing' || state?.phase === 'paused';
}

function formatRoomTime(seconds) {
  const whole = Math.floor(seconds);
  return String(Math.floor(whole / 60)).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0');
}

function openingLabel(room) {
  if (Number.isFinite(room.playback.savedPosition)) return '确认续播';
  return (room.playback.error?.retryable || room.playback.failure === 'unavailable') ? '重试播放器' : room.role === 'host' ? '开始一起看' : '加入观看';
}

// Visual cues are a projection of the same authoritative snapshot as the actions.
function openingScene(room, actions, lost) {
  const host = room.role === 'host';
  const other = host ? 'guest' : 'host';
  const state = room.playback;
  const cue = (heading, mood = 'awake', dim = false) => ({ heading, mood, dim });
  if (room.macOffline) return cue('等放映机上线。', 'sleep');
  if (room.recoveryPlan) {
    if (room.repair === 'complete' && state?.phase === 'parked') return cue('片源修好了。', 'awake', true);
    if (room.repair === 'checking') return cue('正在检查片源。');
    if (room.repair === 'offered') return cue(host ? '片源可以修复。' : '等房主处理。', 'puzzled');
    if (room.repair === 'processing') return cue(room.status === 'queued' ? '修复已排队。' : '正在修复片源。');
    if (room.repair === 'retry') return cue(host ? '可以再试一次。' : '等房主重试。', 'puzzled');
    if (room.repair === 'failed') return cue('需要换部片。', 'puzzled');
  }
  if (room.repair === 'offered') return cue(host ? '声音来晚了。' : '等房主处理。', 'puzzled');
  if (room.repair === 'processing') return cue('正在对齐音画。');
  if (room.error?.code === 'media-expired') return cue('片源已过期。', 'puzzled');
  if (room.status === 'failed') {
    if (room.error?.retryable) return cue(host ? '没下载完。' : '等房主重试。', 'puzzled');
    return cue(host ? '换部片试试。' : '等房主换部片。', 'puzzled');
  }
  if (state?.phase === 'parking') return cue('给这幕夹个签。', 'sleep', true);
  if (state?.error || state?.unsupportedSource || state?.failure === 'unavailable') {
    return cue(Number.isFinite(state.savedPosition) ? '进度还在。' : host ? '没能开场。' : '暂时没连上。', 'puzzled', Number.isFinite(state.savedPosition));
  }
  if (state?.phase === 'parked') return cue(room.recoveryPlan ? '播放中断了。' : '下次接着看', 'sleep', true);
  if (state?.hiddenSeats?.includes(other)) return cue(host ? '等搭档回来。' : '等房主回来。');
  if (actions.allow || state?.permissionSeats?.includes(room.role)) return cue('点一下，开声！');
  if (state?.permissionSeats?.includes(other)) return cue(host ? '等搭档点一下。' : '等房主点一下。');
  if (lost || state?.reconnecting) return cue('正在重新连接。');
  if (state?.failure === 'cancelled') return cue('先等等。');
  if (state?.failure === 'seat-changed') return cue('重新碰个头。');
  if (state?.macWait) return cue(state.macWait.state === 'offline' ? '等放映机上线。' : '正在备片…');
  if (state?.phase === 'releasing') return cue('灯灭了，靠近点。', 'awake', true);
  if (room.status === 'queued') return cue('排上队了。', 'sleep');
  if (room.status === 'downloading') return cue('正在下载…');
  if (room.status === 'preparing') return cue('正在处理视频。');
  if (room.status === 'publishing') return cue('马上就好。');
  if (state?.seats && state.seats[room.role] !== 'idle') {
    if (state.seats[other] !== 'idle') return cue(state.phase === 'receiving' ? '准备开场…' : '碰头成功！');
    return Number.isFinite(state.savedPosition) ? cue('等你一起继续。', 'awake', true) : cue(host ? '等你入座。' : '我坐好啦！');
  }
  if (Number.isFinite(state?.savedPosition)) return cue('从这儿接着看。', 'awake', true);
  return cue(room.presence?.[other] ? '两个人，刚刚好' : host ? '给搭档留了座' : '等房主入座');
}

function canResume(room) {
  return room.role === 'host' && room.playback?.phase === 'parked' && room.playback.canResume === true;
}

function canConfirm(room) {
  const state = room.playback;
  return state && !rtcActive(state) && state.phase !== 'parking' && state.phase !== 'parked' &&
    room.repair !== 'offered' && !state.retiring && !state.unsupportedSource && (!state.error || state.error.retryable && room.role === 'host') &&
    (state.error?.retryable || state.failure === 'unavailable' || state.seats[room.role] === 'idle') && room.status !== 'failed';
}

function roomKeepsPolling(room) {
  return room.status !== 'ended' && room.status !== 'expired' && room.playback?.phase !== 'expired' && (!room.playbackTerminal || room.playbackTerminal === 'ending');
}

function startRoom(roomPresentation) {
  const path = location.pathname;
  const roomPath = '/api' + path;
  let pollVersion = 0;
  let pendingRoomAction;
  let pollTimer;
  let failedAttempt;
  let binding;
  let rtcReceiver;
  let rtcState;
  let rtcSelection;
  let rtcNeedsGesture = false;
  let clickedPermission;
  let rtcReport;
  let visibilityReport;
  let lastHidden = false;
  let sequence = 0;
  let pairedRoom;
  let terminalRoom;
  let roomViewError;
  let suspended = false;
  let disposed = false;
  const headers = { Authorization: 'Bearer ' + (location.hash?.slice(1) ?? ''), 'Content-Type': 'application/json' };
  const claim = { tabId: crypto.randomUUID(), pageId: crypto.randomUUID(), generation: 1 };
  const request = async (path, body) => readResponse(await requestHeaders(path, body, headers));

  const conversation = {
    exchange(action, fields) {
      return request(roomPath + '/' + action, { ...fields, binding });
    },
    filmVolume(volume) {
      rtcReceiver ??= createRtcReceiver();
      rtcReceiver.setVolume(volume);
    },
  };

  // A game request must never hold up a Room poll or a playback action.
  async function playPopcorn(input, signal) {
    return readResponse(await requestHeaders(roomPath + '/popcorn', { binding, ...input }, headers, signal));
  }

  function pairedTerminal(state, room, seatRole) {
    rtcState = visibilityReport = clickedPermission = undefined;
    lastHidden = false;
    rtcNeedsGesture = false;
    detachRtc();
    const role = room?.role ?? pairedRoom?.role ?? seatRole ?? terminalRoom?.role;
    pairedRoom = undefined;
    terminalRoom = { phase: 'terminal', status: state, label: statusLabels[state], role,
      ...(room?.playbackError && { error: room.playbackError.message + (role === 'host' ? '请返回首页重新创建观影。' : '请联系房主重新开播。') }),
      title: room && state !== 'ended' ? room.title || room.bvid + ' · P' + room.part : '观影房间' };
    roomPresentation.show(terminalRoom);
  }

  function renderPairedRoom(room) {
    if (room.status === 'ended' || room.status === 'expired') return pairedTerminal(room.status, room);
    if (room.playback?.phase === 'expired') return pairedTerminal('room-expired', room);
    if (room.playbackTerminal) {
      return pairedTerminal(room.playbackTerminal === 'failed' ? 'playback-failed' : room.playbackTerminal, room);
    }
    terminalRoom = roomViewError = undefined;
    pairedRoom = room;
    failedAttempt = room.error?.retryable ? room.attempt : undefined;
    renderRtc(room);
    publishPairedRoom();
  }

  function detachRtc() {
    if (!rtcSelection) return;
    rtcSelection.connection?.detach();
    rtcSelection = rtcReport = undefined;
  }

  function queueRtcReport(selected, action) {
    if (rtcSelection !== selected || (rtcActive(rtcState) && ['ready', 'gesture-ready', 'connection-pending', 'media-pending', 'permission-pending'].includes(action))) return;
    const { scope, proof } = selected.receiver;
    rtcReport = { action, revision: rtcState.revision, publication: scope.generation, proof,
      ...(!rtcActive(rtcState) && { sequence: ++sequence }) };
    if (!pendingRoomAction) scheduleRoomPoll();
  }

  function rtcLost(selected, reason) {
    if (rtcSelection !== selected || selected.lost) return;
    selected.lost = true;
    rtcNeedsGesture = false;
    selected.connection?.detach();
    publishPairedRoom();
    queueRtcReport(selected, reason === 'rtc-credentials-expired' ? 'audience-expired' :
      !rtcActive(rtcState) && reason === 'rtc-connection-interrupted' ? 'connection-interrupted' : 'lost');
  }

  function invalidateAuthorization(selected) {
    selected.authorized = false;
    selected.authorizing = undefined;
  }

  async function authorizeRtc(selected, gesture) {
    if (!selected?.connection || selected.authorizing || selected.lost || (!rtcActive(rtcState) && document.hidden)) return;
    const attempt = selected.authorizing = {};
    publishPairedRoom();
    try {
      await selected.connection.authorize({ gesture, current: () => selected.authorizing === attempt });
      if (rtcSelection !== selected || selected.authorizing !== attempt || selected.lost) return;
      rtcNeedsGesture = false;
      selected.authorized = true;
      queueRtcReport(selected, rtcActive(rtcState) && rtcState.audienceFailures?.includes(pairedRoom?.role) ?
        'audience-renewed' : gesture && !rtcActive(rtcState) ? 'gesture-ready' : 'ready');
    } catch (error) {
      if (rtcSelection !== selected || selected.authorizing !== attempt || selected.lost) return;
      if (error.name === 'NotAllowedError' && selected.connection.tracksPresent()) {
        clickedPermission = undefined;
        rtcNeedsGesture = true;
        queueRtcReport(selected, 'permission-pending');
      } else rtcLost(selected);
    } finally {
      if (selected.authorizing === attempt) selected.authorizing = undefined;
      if (rtcSelection === selected) publishPairedRoom();
    }
  }

  function renderRtc(room) {
    const state = room.playback;
    const live = rtcActive(state);
    if (live || state?.revision !== rtcState?.revision) {
      visibilityReport = undefined;
      lastHidden = !live && Boolean(state?.hiddenSeats?.includes(room.role));
    }
    if (!state || state.seats[room.role] === 'idle' || state.error || state.unsupportedSource) rtcNeedsGesture = false;
    if (!state || state.revision !== rtcState?.revision || state.publication !== rtcState?.publication ||
        live && (!state.receiving || state.receiver && rtcSelection?.receiver.proof !== state.receiver.proof)) detachRtc();
    rtcState = state;
    if (clickedPermission && (state?.revision !== clickedPermission.revision || live || state.error ||
        state.publication !== clickedPermission.publication && state.permissionPublication !== clickedPermission.publication)) {
      clickedPermission = undefined;
    }
    if (!state) return;
    if (clickedPermission && !state.publication && !document.hidden) {
      // Retirement overtook the click. The same seat can request a fresh
      // connection without reusing either receiver's old Ready proof.
      rtcReport = clickedPermission;
      rtcNeedsGesture = false;
    }

    const { phase, receiver } = state;
    const video = roomPresentation.video;
    const scope = receiver?.scope;
    if ((phase === 'receiving' || live) && !rtcSelection && scope && scope.roomId === room.id && scope.attempt === room.attempt &&
        scope?.epoch === state.revision && scope?.generation === state.publication) {
      rtcReceiver ??= createRtcReceiver();
      if (rtcReceiver.canAttach()) attachRtc(receiver);
    }

    updateVisibility();
    recoverRtc();

    function attachRtc(receiver) {
      const selected = rtcSelection = { receiver };
      try {
        selected.connection = rtcReceiver.attach({
          binding: receiver, scope: {
            roomId: room.id, attempt: room.attempt, epoch: state.revision, version: 0, generation: state.publication,
          }, video,
          async renew() {
            const { token } = await request(roomPath + '/playback', { action: 'renew', binding,
              revision: state.revision, publication: state.publication, proof: receiver.proof });
            if (!token || rtcSelection !== selected) throw new Error('播放授权已失效。');
            return token;
          },
          onRenewal: ok => queueRtcReport(selected, ok ? 'audience-renewed' : 'audience-renewal-failed'),
          onInterruption(reason) {
            if (rtcSelection !== selected || selected.lost) return;
            invalidateAuthorization(selected);
            if (!rtcActive(rtcState)) {
              clickedPermission = undefined;
              rtcNeedsGesture = false;
              queueRtcReport(selected, reason === 'reconnecting' ? 'connection-pending' : 'media-pending');
              if (!pendingRoomAction) void refreshRoom();
            }
            publishPairedRoom();
          },
          onLoss: reason => rtcLost(selected, reason), opening: () => !rtcActive(rtcState), loadSdk: roomPresentation.loadSdk,
        });
        queueRtcReport(selected, 'media-pending');
        void selected.connection.tracksReady.then(() => {
          if (rtcSelection !== selected || selected.lost) return;
          selected.tracksReady = true;
          publishPairedRoom();
          if (rtcNeedsGesture && selected.connection.tracksPresent()) queueRtcReport(selected, 'permission-pending');
          else recoverRtc();
        }, () => rtcLost(selected));
      } catch {
        rtcLost(selected);
      }
    }
  }

  function recoverRtc() {
    const selected = rtcSelection;
    if (selected?.tracksReady && !selected.lost && !selected.authorized && !rtcNeedsGesture &&
        !visibilityReport && selected.connection.tracksPresent()) void authorizeRtc(selected, false);
  }

  function updateVisibility() {
    if (!rtcState || rtcActive(rtcState) || rtcState.seats[pairedRoom.role] === 'idle') return;
    const hidden = Boolean(document.hidden);
    if (hidden === lastHidden) return;
    lastHidden = hidden;
    if (rtcSelection) {
      invalidateAuthorization(rtcSelection);
      rtcSelection.connection?.setOpeningHidden?.(hidden);
    }
    if (!rtcSelection?.lost) rtcReport = undefined;
    visibilityReport = { action: hidden ? 'hidden' : 'visible', revision: rtcState.revision, sequence: ++sequence };
  }

  function roomFeedback(room) {
    const host = room.role === 'host';
    const otherRole = host ? 'guest' : 'host';
    const other = host ? '搭档' : '房主';
    const state = room.playback;
    if (room.macOffline) return 'Mac 放映机离线，连接后会自动继续准备。';
    if (state?.audienceFailures?.length) {
      return state.audienceFailures.includes(room.role) ? '本端播放授权更新失败，正在重试。' : other + '的播放授权更新失败，正在重试。';
    }
    if (room.recoveryPlan) {
      if (room.repair === 'complete' && state?.phase === 'parked') {
        const start = state.savedPosition === 0 ? '从片头开始' : '从 ' + formatRoomTime(state.savedPosition) + ' 继续';
        return (host ? '请发起续播' : '等待房主发起续播') + '，两人确认后' + start + '。';
      }
      if (room.repair === 'offered') {
        if (!host) return '播放已中断。等待房主决定是否修复，原片和进度已保留。';
        return room.recoveryPlan === '480p' ? '修复需要转为 480p。你可以保留原片和进度，稍后再决定。'
          : '已确认片源问题，可以用保留的原片修复。';
      }
      if (room.repair === 'retry') return host ? '上次处理暂时未能完成。原片和进度已保留，可手动重试。' : '原片和进度已保留，等待房主重试。';
      if (room.repair === 'failed') return '这份片源无法修复，请房主选择其他视频。';
      if (room.recoveryPlan === 'original' && state?.phase === 'parked') return host
        ? '播放已中断，原片已保留。发起续播后需双方确认。' : '播放已中断，等待房主发起续播，双方确认后继续。';
    }
    if (room.repair === 'checking') return '正在检查保留的视频能否修复。';
    if (room.repair === 'offered') return host
      ? '已确认音轨起点偏移。处理保留的视频后，两端就绪即可从片头开播。' : '等待房主处理视频。';
    if (room.repair === 'processing') return room.status === 'queued' ? '等待处理此房间保留的视频。' : '正在处理此房间保留的视频。';
    const error = state?.error ?? room.error;
    if (error) {
      const detail = error.observed?.frameRate ? '（' + error.observed.frameRate + ' fps）' :
        error.observed?.width ? '（' + error.observed.width + '×' + error.observed.height + '）' : '';
      return error.message + detail + (error.retryable ? host ? '可以重试。' : '请等待房主重试。' :
        host ? '请返回首页选择其他视频。' : '请让房主更换视频。');
    }
    if (!state) return room.presence[otherRole] ? other + '在线' : '等待' + other + '进入';
    const { phase, seats, failure, retiring, control } = state;
    if (phase === 'parking') return failure === 'cleanup' ? '无法确认播放器已关闭或进度已保存。' : '正在等待播放器确认停止位置。';
    if (phase === 'parked') {
      const saved = '已保存进度 ' + formatRoomTime(state.savedPosition);
      if (!host) return '等待房主发起续播，双方确认后从上次的位置继续。';
      return canResume(room) ? '发起续播后，双方确认才能一起看。' : saved + '。';
    }
    const local = seats[room.role];
    const peer = seats[otherRole];
    const reconnecting = !rtcSelection?.tracksReady || rtcSelection.lost || !rtcSelection.connection.tracksPresent();
    const needsGesture = rtcNeedsGesture && !reconnecting;
    return rtcActive(state) ? (needsGesture ? '浏览器需要你允许播放。'
      : reconnecting ? '正在重新连接…'
      : phase === 'playing' && !rtcSelection.authorized ? '正在尝试本机播放…'
      : control?.pending ? '正在应用播放操作…'
      : control?.failure === 'unconfirmed' ? '无法确认播放操作结果。'
      : control?.failure ? '播放操作未执行。'
      : room.presence[otherRole] ? '' : other + '连接中断。')
      : state.unsupportedSource ? '此视频不符合当前 RTC 播放配置。导入已保留，请用其他视频新建观影。'
      : state.hiddenSeats?.includes(otherRole) ? '等待对方回到前台（' + other + '）。'
      : state.permissionSeats?.includes(room.role) ? '浏览器需要你允许播放。'
      : state.permissionSeats?.includes(otherRole) ? '等待' + other + '允许播放。'
      : state.macWait?.state === 'offline' ? 'Mac 放映机离线，连接后会自动准备开播。'
      : state.macWait?.state === 'closing' ? '正在关闭上一次放映…'
      : state.macWait?.state === 'restoring' ? 'Mac 放映机正在重新下载影片…'
      : state.macWait?.state === 'fetching' ? 'Mac 放映机正在校验影片…'
      : state.reconnecting ? '正在重新连接…'
      : retiring ? (failure === 'cleanup' ? '无法确认播放器已关闭。' : '正在关闭播放器…')
      : failure === 'cancelled' ? '已取消开播。'
      : failure === 'seat-changed' && local === 'idle' ? '席位已更换，请确认本端已准备好。'
      : failure === 'unavailable' ? '播放器暂时无法准备，请重试。'
      : room.status === 'failed' ? (room.error?.retryable ? host ? '可以重新导入这部视频。' : '等待房主重试导入。' : '请房主另选视频。')
      : lastHidden ? '返回此页面后将继续准备开播。'
      : phase === 'releasing' ? '两端已就绪，正在开播…'
      : needsGesture ? '浏览器需要你允许播放。'
      : local === 'idle' && peer !== 'idle' ? other + '已准备。点「' + openingLabel(room) + '」' +
        (Number.isFinite(state.savedPosition) ? '，从 ' + formatRoomTime(state.savedPosition) + ' 继续。' : '，两端就绪后一起开播。')
      : local === 'idle' && Number.isFinite(state.savedPosition) ? '请确认续播，双方确认后从 ' + formatRoomTime(state.savedPosition) + ' 继续。'
      : local === 'idle' ? (host ? '两端都准备好后，从片头一起播放。' : '点加入观看，等房主准备好后一起开播。')
      : !room.presence[otherRole] ? '等待' + other + '进入。'
      : peer === 'idle' && Number.isFinite(state.savedPosition) ? '等待' + other + '确认续播。'
      : peer === 'idle' ? '等待' + other + (host ? '加入观看。' : '开始一起看。')
      : room.status !== 'ready' ? '等待视频导入完成。'
      : local === 'ready' ? '等待' + other + '的播放器就绪。' : '正在准备本端播放器…';
  }

  function roomActions(room) {
    const state = room.playback;
    const availability = (blocked = false) => pendingRoomAction || blocked ? 'disabled' : 'enabled';
    const actions = {};
    if (state?.canRetryAudience) actions.renewAudience = availability();
    if (canConfirm(room)) actions.confirm = availability();
    if (canResume(room)) actions.resume = availability();
    if (state?.permissionPublication && !state.publication) {
      actions.allow = availability(lastHidden || Boolean(visibilityReport));
    } else if (rtcNeedsGesture && state) {
      actions.allow = rtcSelection?.tracksReady && !rtcSelection.lost && !rtcSelection.authorizing &&
        !lastHidden && !visibilityReport && rtcSelection.connection.tracksPresent()
        ? 'enabled' : 'disabled';
    }
    if (room.role === 'host') {
      if (state?.canRepair) actions[room.recoveryPlan === '480p' ? 'repair-480p' : 'repair'] = availability();
      if (state?.canEndInterruption) actions['end-interruption'] = availability();
      if (state?.canRetryRenewal) actions.renew = availability();
      if (failedAttempt) actions.retry = availability();
      if (state?.canCancel) actions.cancel = availability();
      if (state?.control) actions.end = availability();
    }
    if (state?.control) {
      const blocked = Boolean(state.control.pending) || state.control.failure === 'unconfirmed';
      actions[state.phase === 'paused' ? 'play' : 'pause'] = availability(blocked);
      actions.seek = availability(blocked);
    }
    return actions;
  }

  function publishPairedRoom(error) {
    if (suspended || !pairedRoom) return;
    if (error !== undefined) roomViewError = error;
    const room = pairedRoom;
    const state = room.playback;
    const viewing = rtcActive(state);
    const repairing = room.recoveryPlan && ['checking', 'offered', 'processing', 'retry', 'failed'].includes(room.repair);
    const parkingPhase = !repairing && ['parking', 'parked'].includes(state?.phase) ? state.phase : undefined;
    const restoring = state?.macWait?.state === 'restoring';
    const status = viewing ? state.phase : restoring ? 'downloading' : parkingPhase ?? (room.error?.code === 'media-expired' ? 'media-expired' : room.status);
    const actions = roomActions(room);
    const uncertain = state?.control?.failure === 'unconfirmed';
    const applying = state?.control?.pending || pendingRoomAction?.sharedControl;
    const commandLabel = uncertain ? '操作结果未确认' : applying ? '操作待确认' : undefined;
    const percent = state?.macWait?.processingPercent ?? room.processingPercent;
    const preparationLabel = status === 'preparing' && Number.isInteger(percent) && percent > 0 && percent < 100
      ? statusLabels.preparing + ' · ' + percent + '%'
      : room.macOffline ? '等待 Mac 上线'
      : state?.macWait?.processingPercent ? 'Mac 正在处理视频 · ' + percent + '%'
      : room.status === 'queued' && room.repair === 'processing' ? '等待处理视频'
      : room.repair === 'checking' ? '正在检查片源' : room.repair === 'retry' ? '等待房主重试修复'
      : room.repair === 'offered' ? '视频需要处理' : room.repair === 'failed' ? '视频处理失败' : statusLabels[status];
    roomPresentation.show({
      conversation,
      phase: viewing ? 'viewing' : parkingPhase ?? 'opening',
      role: room.role, viewingLink: room.viewingLink, title: room.title || room.bvid + ' · P' + room.part,
      ...(!viewing && openingScene(room, actions, rtcSelection?.lost)),
      popcorn: room.popcorn && (!state || state.phase === 'waiting') && !roomViewError && !room.error &&
        !state?.error && !state?.unsupportedSource && !['cleanup', 'unavailable'].includes(state?.failure) &&
        !state?.permissionSeats?.length && !state?.permissionPublication && !actions.allow && !rtcSelection?.lost
        ? { board: room.popcorn, attempt: room.attempt, play: playPopcorn } : undefined,
      presence: room.presence, part: room.part, coverUrl: room.coverUrl,
      hiddenSeats: state?.hiddenSeats, permissionSeats: state?.permissionSeats,
      download: restoring ? state.macWait.download : status === 'downloading' ? room.download : undefined,
      processingPercent: status === 'preparing' && Number.isInteger(percent) && percent > 0 && percent < 100 ? percent : undefined,
      detail: room.partTitle, status, label: commandLabel ?? preparationLabel, controlLabel: commandLabel,
      sourceQuality: room.sourceQuality ? room.sourceQuality.width + ' × ' + room.sourceQuality.height : undefined,
      feedback: !viewing && rtcSelection?.lost ? '本端播放器连接已中断。' : roomFeedback(room),
      error: roomViewError || room.error?.message || '',
      duration: Number.isFinite(room.duration) ? room.duration : undefined,
      position: commandLabel ? undefined : state?.displayPosition ?? state?.control?.position,
      savedPosition: state?.savedPosition, resumeUntil: state?.resumeUntil, interrupted: Boolean(room.recoveryPlan),
      repairLabel: room.repair === 'retry' ? '重新处理' : '处理后再试',
      seats: state?.seats, actions,
      openingLabel: actions.resume ? '发起续播' : actions.confirm ? openingLabel(room) : undefined,
      hasVideo: Boolean(rtcSelection?.connection && !rtcSelection.lost),
    });
  }

  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(refreshRoom, delay);
  }

  function scheduleRoomPoll() {
    if (suspended) return;
    const opening = ['preparing', 'receiving', 'releasing'].includes(rtcState?.phase);
    schedulePoll((visibilityReport || rtcReport) && !rtcActive(rtcState) ? 0 : opening ? 200 : 1000);
  }

  async function refreshRoom(open = false, takeover = false) {
    if (suspended) return;
    clearTimeout(pollTimer);
    const version = ++pollVersion;
    try {
      const report = open ? undefined : visibilityReport ?? rtcReport;
      const action = open ? '/open' : report ? '/playback' : '/presence';
      const room = await request(roomPath + action, open ? { ...claim, takeover } : { ...report, binding });
      if (version !== pollVersion) return;
      if (visibilityReport === report) visibilityReport = undefined;
      if (rtcReport === report) rtcReport = undefined;
      if (room.binding) binding = room.binding;
      renderPairedRoom(room);
      if (roomKeepsPolling(room)) scheduleRoomPoll();
    } catch (error) {
      if (version !== pollVersion) return;
      if (error.status === 401) return pairedTerminal('unauthorized');
      if (error.status === 409) return pairedTerminal(error.occupied ? 'occupied' : 'superseded', undefined, error.seatRole);
      if (error.status === 404) return pairedTerminal('missing');
      if (pairedRoom) publishPairedRoom(error.message);
      else roomPresentation.show(terminalRoom
        ? { ...terminalRoom, error: error.message }
        : { phase: 'loading', error: error.message });
      pollTimer = setTimeout(() => refreshRoom(open), 2000);
    }
  }

  async function roomAction(action, body) {
    if (pendingRoomAction) return;
    const pending = pendingRoomAction = { sharedControl: ['pause', 'play', 'seek', 'end'].includes(body.action) };
    pollVersion++;
    clearTimeout(pollTimer);
    publishPairedRoom('');
    let resume = true;
    let feedback;
    try {
      const room = await request(roomPath + '/' + action, { ...body, binding });
      if (pendingRoomAction !== pending) return;
      renderPairedRoom(room);
      if (room.playbackConflict) feedback = '播放状态已更新，请重试。';
      resume = roomKeepsPolling(room);
    } catch (error) {
      if (pendingRoomAction !== pending) return;
      if ([401, 409].includes(error.status)) {
        resume = false;
        pairedTerminal(error.status === 401 ? 'unauthorized' : 'superseded');
      } else {
        feedback = error.message;
      }
    } finally {
      if (pendingRoomAction === pending) {
        pendingRoomAction = undefined;
        publishPairedRoom(feedback);
        if (resume) scheduleRoomPoll();
      }
    }
  }

  function sendRtcOpening(action) {
    if (!rtcState || pendingRoomAction) return;
    if (action === 'resume' && (rtcState.phase !== 'parked' || !rtcState.canResume)) return;
    if (action === 'confirm' || action === 'resume') {
      rtcReceiver ??= createRtcReceiver();
      void rtcReceiver.prime(roomPresentation.video).catch(() => {});
    }
    void roomAction('playback', { action, revision: rtcState.revision,
      ...(document.hidden && ['confirm', 'resume'].includes(action) && { hidden: true, sequence: ++sequence }) });
  }

  function sendRtcControl(action, fields = {}) {
    if (!rtcState?.control) return;
    void roomAction('playback', {
      action, commandId: crypto.randomUUID(), publication: rtcState.publication,
      controlRevision: rtcState.control.revision, ...fields,
    });
  }

  function onRoomPageHide(event) {
    if (suspended) return;
    suspended = true;
    if (event?.persisted && rtcState && !rtcActive(rtcState) && pairedRoom && rtcState.seats[pairedRoom.role] !== 'idle') {
      lastHidden = true;
      visibilityReport = { action: 'hidden', revision: rtcState.revision, sequence: ++sequence };
      void requestHeaders(roomPath + '/playback', { ...visibilityReport, binding }, headers).catch(() => {});
    } else if (rtcSelection && !rtcActive(rtcState)) {
      rtcLost(rtcSelection);
      if (rtcReport) void fetch(apiOrigin + roomPath + '/playback', {
        method: 'POST', credentials: 'omit', keepalive: true,
        headers, body: JSON.stringify({ ...rtcReport, binding }),
      }).catch(() => {});
    }
    detachRtc();
    pendingRoomAction = undefined;
    pollVersion++;
    clearTimeout(pollTimer);
  }

  function onRoomPageShow(event) {
    if (!event.persisted || disposed) return;
    suspended = false;
    if (rtcActive(rtcState)) publishPairedRoom();
    else if (pairedRoom) updateVisibility();
    refreshRoom(!binding);
  }

  function onRoomVisibility() {
    if (suspended || !pairedRoom || rtcActive(rtcState)) return;
    updateVisibility();
    if (visibilityReport && !pendingRoomAction) void refreshRoom();
    publishPairedRoom();
  }

  function performRoomAction(action, position) {
    if (suspended) return;
    if (action === 'takeover' && terminalRoom?.status === 'occupied') {
      void refreshRoom(true, true);
      return;
    }
    if (!pairedRoom || roomActions(pairedRoom)[action] !== 'enabled') return;
    switch (action) {
      case 'allow':
        if (rtcSelection) {
          if (!rtcActive(rtcState)) clickedPermission = { action: 'allow', revision: rtcState.revision, publication: rtcState.publication };
          void authorizeRtc(rtcSelection, true);
        } else if (rtcState.permissionPublication) {
          rtcReceiver ??= createRtcReceiver();
          void rtcReceiver.prime(roomPresentation.video).catch(() => {});
          rtcNeedsGesture = false;
          void roomAction('playback', { action: 'allow', revision: rtcState.revision, publication: rtcState.permissionPublication });
        }
        break;
      case 'end-interruption':
      case 'repair-480p':
      case 'repair':
      case 'confirm':
      case 'resume':
      case 'cancel':
        sendRtcOpening(action);
        break;
      case 'renewAudience':
        if (rtcSelection?.connection && !rtcSelection.lost) rtcSelection.connection.retryRenewal();
        else void refreshRoom();
        break;
      case 'renew':
        void roomAction('playback', { action: 'retry-renewal', revision: rtcState.revision, publication: rtcState.publication });
        break;
      case 'retry':
        void roomAction('retry', { attempt: failedAttempt });
        break;
      case 'play':
      case 'pause':
      case 'end':
        sendRtcControl(action);
        break;
      case 'seek':
        if (Number.isFinite(position)) sendRtcControl('seek', { position });
        break;
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    onRoomPageHide();
    window.removeEventListener('pagehide', onRoomPageHide);
    window.removeEventListener('pageshow', onRoomPageShow);
    document.removeEventListener('visibilitychange', onRoomVisibility);
  }

  roomPresentation.show({ phase: 'loading' });
  void refreshRoom(true);
  window.addEventListener('pagehide', onRoomPageHide);
  window.addEventListener('pageshow', onRoomPageShow);
  document.addEventListener('visibilitychange', onRoomVisibility);
  return { performRoomAction, dispose };
}

export { formatRoomTime, startRoom };
