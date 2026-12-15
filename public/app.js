import { createRtcReceiver } from './rtc-receiver.js';

const apiOrigin = document.querySelector('meta[name="watch-api-origin"]')?.content ?? '';
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const statusLabels = {
  queued: '等待导入',
  downloading: '正在下载',
  preparing: '正在准备视频',
  ready: '视频已就绪',
  playing: '正在播放',
  paused: '已暂停',
  parking: '正在停播并保存进度…',
  parked: '稍后续播',
  publishing: '正在发布视频',
  'media-expired': '视频资源已过期',
  failed: '导入失败',
  ended: '房间已结束。',
  ending: '正在结束房间…',
  'end-unconfirmed': '房间已关闭访问，尚无法确认播放器已停止。',
  finished: '已播完。',
  expired: '房间已过期',
  'room-expired': '此房间的续播期限已过。',
  'playback-failed': '本场播放中断。',
  missing: '找不到房间。',
  unauthorized: '请使用已配对的浏览器，或以房主身份登录。',
  superseded: '此席位已在另一个页面打开。刷新可重新进入。',
};

async function requestHeaders(path, body) {
  try {
    const deadline = AbortSignal.timeout(12_000);
    return await fetch(apiOrigin + path, {
      credentials: 'include',
      // A sent Pause must survive full-document Room navigation.
      keepalive: body?.action === 'pause',
      ...(body !== undefined && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
      signal: deadline,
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
  throw error;
}

async function request(path, body) {
  return readResponse(await requestHeaders(path, body));
}

function readTabState(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeTabState(key, value) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    // The room remains usable in browsers that block local storage.
  }
}

function createPageClaim(path) {
  const key = 'watch-party-seat:' + path;
  const previous = readTabState(key);
  const recoverable = typeof previous?.tabId === 'string' && uuidPattern.test(previous.tabId) &&
    Number.isSafeInteger(previous.generation) && previous.generation > 0 && previous.generation < Number.MAX_SAFE_INTEGER;
  const tabId = recoverable ? previous.tabId : crypto.randomUUID();
  const generation = recoverable ? previous.generation + 1 : 1;
  writeTabState(key, { tabId, generation });
  return { tabId, generation, pageId: crypto.randomUUID() };
}

function rtcActive(state) {
  return state?.phase === 'playing' || state?.phase === 'paused';
}

function formatRoomTime(seconds) {
  const whole = Math.floor(seconds);
  return String(Math.floor(whole / 60)).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0');
}

function openingLabel(room) {
  if (room.playback.phase === 'parked') return '从 ' + formatRoomTime(room.playback.savedPosition) + ' 继续';
  return room.playback.failure === 'unavailable' ? '重试播放器' : room.role === 'host' ? '开始一起看' : '加入观看';
}

function canResume(room) {
  return room.role === 'host' && room.playback?.phase === 'parked' && room.playback.canResume === true;
}

function canConfirm(room) {
  const state = room.playback;
  return state && !rtcActive(state) && state.phase !== 'parking' && state.phase !== 'parked' &&
    !state.retiring && !state.unsupportedSource &&
    (state.failure === 'unavailable' || state.seats[room.role] === 'idle') && room.status !== 'failed';
}

function roomKeepsPolling(room) {
  return room.status !== 'ended' && room.status !== 'expired' && room.playback?.phase !== 'expired' && (!room.playbackTerminal || room.playbackTerminal === 'ending');
}

function startRoom(roomPresentation) {
  const path = location.pathname;
  const roomPath = '/api' + path;
  let pollVersion = 0;
  let pendingHostAction;
  let pollTimer;
  let failedAttempt;
  let binding;
  let rtcReceiver;
  let rtcState;
  let rtcSelection;
  let rtcNeedsGesture = false;
  let rtcReport;
  let pairedRoom;
  let terminalRoom;
  let roomViewError;
  let suspended = false;
  let disposed = false;
  const claim = createPageClaim(path);

  function pairedTerminal(state, room) {
    rtcState = undefined;
    rtcNeedsGesture = false;
    detachRtc();
    const role = room?.role ?? pairedRoom?.role ?? terminalRoom?.role;
    pairedRoom = undefined;
    terminalRoom = { phase: 'terminal', status: state, label: statusLabels[state], role,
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
    if (rtcSelection !== selected || (rtcActive(rtcState) && action !== 'lost')) return;
    const { scope, proof } = selected.receiver;
    rtcReport = { action, revision: rtcState.revision, publication: scope.generation, proof };
    if (!pendingHostAction) scheduleRoomPoll();
  }

  function rtcLost(selected) {
    if (rtcSelection !== selected || selected.lost) return;
    selected.lost = true;
    selected.connection?.detach();
    publishPairedRoom();
    queueRtcReport(selected, 'lost');
  }

  async function authorizeRtc(selected, gesture) {
    if (!selected?.connection || selected.authorizing || selected.lost) return;
    selected.authorizing = true;
    publishPairedRoom();
    try {
      await selected.connection.authorize({ gesture });
      if (rtcSelection !== selected || selected.lost) return;
      rtcNeedsGesture = false;
      selected.authorized = true;
      queueRtcReport(selected, 'ready');
    } catch (error) {
      if (rtcSelection !== selected || selected.lost) return;
      if (error.name === 'NotAllowedError' && selected.connection.tracksPresent()) {
        rtcNeedsGesture = true;
        queueRtcReport(selected, 'permission-pending');
      } else rtcLost(selected);
    } finally {
      selected.authorizing = false;
      if (rtcSelection === selected) publishPairedRoom();
    }
  }

  function renderRtc(room) {
    const state = room.playback;
    const live = rtcActive(state);
    if (!state || state.seats[room.role] === 'idle' || state.unsupportedSource) rtcNeedsGesture = false;
    if (!state || state.revision !== rtcState?.revision || state.publication !== rtcState?.publication ||
        live && (!state.receiving || state.receiver && rtcSelection?.receiver.proof !== state.receiver.proof)) detachRtc();
    rtcState = state;
    if (!state) return;

    const { phase, receiver } = state;
    const video = roomPresentation.video;
    const scope = receiver?.scope;
    if ((phase === 'receiving' || live) && !rtcSelection && scope && scope.roomId === room.id && scope.attempt === room.attempt &&
        scope?.epoch === state.revision && scope?.generation === state.publication) {
      rtcReceiver ??= createRtcReceiver();
      if (rtcReceiver.canAttach()) attachRtc(receiver);
    }

    function attachRtc(receiver) {
      const selected = rtcSelection = { receiver };
      try {
        selected.connection = rtcReceiver.attach({
          binding: receiver, scope: {
            roomId: room.id, attempt: room.attempt, epoch: state.revision, version: 0, generation: state.publication,
          }, video,
          onLoss: () => rtcLost(selected), opening: () => !rtcActive(rtcState), loadSdk: roomPresentation.loadSdk,
        });
        void selected.connection.tracksReady.then(() => {
          if (rtcSelection !== selected || selected.lost) return;
          selected.tracksReady = true;
          publishPairedRoom();
          if (!selected.connection.tracksPresent()) rtcLost(selected);
          else if (rtcNeedsGesture) queueRtcReport(selected, 'permission-pending');
          else void authorizeRtc(selected, false);
        }, () => rtcLost(selected));
      } catch {
        rtcLost(selected);
      }
    }
  }

  function roomFeedback(room) {
    const host = room.role === 'host';
    const otherRole = host ? 'guest' : 'host';
    const other = host ? '访客' : '房主';
    const state = room.playback;
    if (!state) return room.presence[otherRole] ? other + '在线' : '等待' + other + '进入';
    const { phase, seats, failure, retiring, control } = state;
    if (phase === 'parking') return failure === 'cleanup' ? '无法确认播放器已关闭或进度已保存。' : '正在等待播放器确认停止位置。';
    if (phase === 'parked') {
      const saved = '已保存进度 ' + formatRoomTime(state.savedPosition);
      return host ? saved + '。' : saved + '，等待房主继续。';
    }
    const local = seats[room.role];
    const peer = seats[otherRole];
    const reconnecting = !rtcSelection?.tracksReady || rtcSelection.lost;
    const needsGesture = rtcNeedsGesture && !reconnecting;
    return rtcActive(state) ? (needsGesture ? '浏览器需要你允许播放。'
      : reconnecting ? '正在重新连接…'
      : phase === 'playing' && !rtcSelection.authorized ? '正在尝试本机播放…'
      : control?.pending ? '正在应用播放操作…'
      : control?.failure === 'unconfirmed' ? '无法确认播放操作结果。'
      : host && control?.failure ? '播放操作未执行。'
      : room.presence[otherRole] ? '' : other + '连接中断。')
      : state.unsupportedSource ? '此视频不符合当前 RTC 播放配置。导入已保留，请用其他视频新建观影。'
      : retiring ? (failure === 'cleanup' ? '无法确认播放器已关闭。' : '正在关闭播放器…')
      : failure === 'cancelled' ? '已取消开播。'
      : failure === 'seat-changed' && local === 'idle' ? '席位已更换，请确认本端已准备好。'
      : failure === 'revoked' ? '配对已撤销。'
      : failure === 'unavailable' ? '播放器暂时无法准备，请重试。'
      : room.status === 'failed' ? (room.error?.retryable ? host ? '可以重新导入这部视频。' : '等待房主重试导入。' : '请房主另选视频。')
      : phase === 'releasing' ? '两端已就绪，正在开播…'
      : rtcNeedsGesture ? '浏览器需要你允许播放。'
      : local === 'idle' && peer !== 'idle' ? other + '已准备。' + (host ? '点开始一起看' : '点加入观看') +
        (Number.isFinite(state.savedPosition) ? '，从 ' + formatRoomTime(state.savedPosition) + ' 继续。' : '，两端就绪后一起开播。')
      : local === 'idle' ? (host ? '两端都准备好后，从片头一起播放。' : '点加入观看，等房主准备好后一起开播。')
      : !room.presence[otherRole] ? '等待' + other + '进入。'
      : peer === 'idle' ? '等待' + other + (host ? '加入观看。' : '开始一起看。')
      : room.status !== 'ready' ? '等待视频导入完成。'
      : local === 'ready' ? '等待' + other + '的播放器就绪。' : '正在准备本端播放器…';
  }

  function roomActions(room) {
    const state = room.playback;
    const availability = (blocked = false) => pendingHostAction || blocked ? 'disabled' : 'enabled';
    const actions = {};
    if (canConfirm(room)) actions.confirm = availability();
    if (canResume(room)) actions.resume = availability();
    if (rtcNeedsGesture && state) {
      actions.allow = rtcSelection?.tracksReady && !rtcSelection.lost && !rtcSelection.authorizing
        ? 'enabled' : 'disabled';
    }
    if (room.role === 'host') {
      if (failedAttempt) actions.retry = availability();
      if (state?.canCancel) actions.cancel = availability();
      if (state?.control) {
        const blocked = Boolean(state.control.pending) || state.control.failure === 'unconfirmed';
        actions[state.phase === 'paused' ? 'play' : 'pause'] = availability(blocked);
        actions.seek = availability(blocked);
        actions.end = availability();
      }
    }
    return actions;
  }

  function publishPairedRoom(error) {
    if (suspended || !pairedRoom) return;
    if (error !== undefined) roomViewError = error;
    const room = pairedRoom;
    const state = room.playback;
    const viewing = rtcActive(state);
    const parkingPhase = state?.phase === 'parking' || state?.phase === 'parked' ? state.phase : undefined;
    const status = viewing ? state.phase : parkingPhase ?? (room.error?.code === 'media-expired' ? 'media-expired' : room.status);
    const actions = roomActions(room);
    const uncertain = state?.control?.failure === 'unconfirmed';
    const applying = state?.control?.pending || pendingHostAction?.sharedControl;
    const commandLabel = uncertain ? '操作结果未确认' : applying ? '操作待确认' : undefined;
    roomPresentation.show({
      phase: viewing ? 'viewing' : parkingPhase ?? 'opening',
      role: room.role, title: room.title || room.bvid + ' · P' + room.part,
      detail: room.partTitle, status, label: commandLabel ?? statusLabels[status],
      feedback: !viewing && rtcSelection?.lost ? '本端播放器连接已中断。' : roomFeedback(room),
      error: roomViewError || room.error?.message || '',
      duration: Number.isFinite(room.duration) ? room.duration : undefined,
      position: commandLabel ? undefined : state?.displayPosition ?? state?.control?.position,
      savedPosition: state?.savedPosition, resumeUntil: state?.resumeUntil,
      seats: state?.seats, actions,
      openingLabel: actions.confirm || actions.resume ? openingLabel(room) : undefined,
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
    schedulePoll(rtcReport && !rtcActive(rtcState) ? 0 : opening ? 200 : 1000);
  }

  async function refreshRoom(open = false) {
    if (suspended) return;
    clearTimeout(pollTimer);
    const version = ++pollVersion;
    try {
      const report = open ? undefined : rtcReport;
      const action = open ? '/open' : report ? '/playback' : '/presence';
      const room = await request(roomPath + action, open ? claim : { ...report, binding });
      if (version !== pollVersion) return;
      if (rtcReport === report) rtcReport = undefined;
      if (room.binding) binding = room.binding;
      renderPairedRoom(room);
      if (roomKeepsPolling(room)) scheduleRoomPoll();
    } catch (error) {
      if (version !== pollVersion) return;
      if (error.status === 401) return pairedTerminal('unauthorized');
      if (error.status === 409) return pairedTerminal('superseded');
      if (error.status === 404) return pairedTerminal('missing');
      if (pairedRoom) publishPairedRoom(error.message);
      else roomPresentation.show(terminalRoom
        ? { ...terminalRoom, error: error.message }
        : { phase: 'loading', error: error.message });
      pollTimer = setTimeout(() => refreshRoom(open), 2000);
    }
  }

  async function hostAction(action, body) {
    if (pendingHostAction) return;
    const pending = pendingHostAction = { sharedControl: ['pause', 'play', 'seek', 'end'].includes(body.action) };
    pollVersion++;
    clearTimeout(pollTimer);
    publishPairedRoom('');
    let resume = true;
    let feedback;
    try {
      const room = await request(roomPath + '/' + action, { ...body, binding });
      if (pendingHostAction !== pending) return;
      renderPairedRoom(room);
      if (room.playbackConflict) feedback = '播放状态已更新，请重试。';
      resume = roomKeepsPolling(room);
    } catch (error) {
      if (pendingHostAction !== pending) return;
      if ([401, 409].includes(error.status)) {
        resume = false;
        pairedTerminal(error.status === 401 ? 'unauthorized' : 'superseded');
      } else {
        feedback = error.message;
      }
    } finally {
      if (pendingHostAction === pending) {
        pendingHostAction = undefined;
        publishPairedRoom(feedback);
        if (resume) scheduleRoomPoll();
      }
    }
  }

  function sendRtcOpening(action) {
    if (!rtcState || pendingHostAction) return;
    if (action === 'resume' && (rtcState.phase !== 'parked' || !rtcState.canResume)) return;
    if (action === 'confirm' || action === 'resume') {
      rtcReceiver ??= createRtcReceiver();
      void rtcReceiver.prime(roomPresentation.video).catch(() => {});
    }
    void hostAction('playback', { action, revision: rtcState.revision });
  }

  function sendRtcControl(action, fields = {}) {
    if (!rtcState?.control) return;
    void hostAction('playback', {
      action, commandId: crypto.randomUUID(), publication: rtcState.publication,
      controlRevision: rtcState.control.revision, ...fields,
    });
  }

  function onRoomPageHide() {
    if (suspended) return;
    suspended = true;
    if (rtcSelection && !rtcActive(rtcState)) {
      rtcLost(rtcSelection);
      if (rtcReport) void fetch(apiOrigin + roomPath + '/playback', {
        method: 'POST', credentials: 'include', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...rtcReport, binding }),
      }).catch(() => {});
    }
    detachRtc();
    pendingHostAction = undefined;
    pollVersion++;
    clearTimeout(pollTimer);
  }

  function onRoomPageShow(event) {
    if (!event.persisted || disposed) return;
    suspended = false;
    if (rtcActive(rtcState)) publishPairedRoom();
    refreshRoom(!binding);
  }

  function onRoomVisibility() {
    if (document.hidden && rtcSelection?.authorized && !rtcActive(rtcState)) rtcLost(rtcSelection);
  }

  function performRoomAction(action, position) {
    if (suspended) return;
    if (action === 'sign-in' && terminalRoom?.status === 'unauthorized') {
      location.assign('/');
      return;
    }
    if (!pairedRoom || roomActions(pairedRoom)[action] !== 'enabled') return;
    switch (action) {
      case 'allow':
        void authorizeRtc(rtcSelection, true);
        break;
      case 'confirm':
      case 'resume':
      case 'cancel':
        sendRtcOpening(action);
        break;
      case 'retry':
        void hostAction('retry', { attempt: failedAttempt });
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
