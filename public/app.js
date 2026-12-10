import { createPageFullscreen, createPlayer } from './player.js';
import { createRtcReceiver } from './rtc-receiver.js';

const byId = id => document.getElementById(id);
const sourceForm = byId('source-form');
const retry = byId('retry');
const roomError = byId('room-error');
const actionMessage = byId('action-message');
const apiOrigin = document.querySelector('meta[name="watch-api-origin"]')?.content ?? '';
const visitor = location.pathname.startsWith('/invite/');
const path = visitor ? location.pathname.replace('/invite/', '/rooms/') : location.pathname;
const roomPath = path.startsWith('/rooms/') ? '/api' + path : null;
const player = createPlayer({ apiOrigin, roomPath, role: visitor ? 'visitor' : 'host' });
let fullscreen;
const visitorPollMs = 1500;
const canShare = typeof navigator.share === 'function';
let pollVersion = 0;
let visitorJoin;
let visitorPost;
let pendingHostAction;
let displayedRequests = '';
let pollTimer;
let failedAttempt;
let publicMedia;
let roomMode;
let roomClaim;
let binding;
let viewingDraft;
let rtcReceiver;
let rtcState;
let rtcSelection;
let rtcNeedsGesture = false;
let rtcReport;
let roomPresentation;
let pairedRoom;
let terminalRoom;
let roomViewError;
const draftKey = 'watch-party-create';
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const statusLabels = {
  queued: '等待导入',
  downloading: '正在下载',
  preparing: '正在准备视频',
  publishing: '正在发布视频',
  ready: '视频已就绪',
  playing: '正在播放',
  paused: '已暂停',
  parking: '正在停播…',
  parked: '已停播',
  'media-expired': '公开视频已过期',
  failed: '导入失败',
  pending: '等待房主批准',
  waiting: '已获批准，等待视频导入完成。',
  expired: '邀请已过期或失效，请向房主索取新邀请。',
  full: '唯一访客席位已被占用。',
  ended: '房间已结束。',
  ending: '正在结束房间…',
  'end-unconfirmed': '房间已关闭访问，尚无法确认播放器已停止。',
  finished: '已播完。',
  'room-expired': '此房间的续播期限已过。',
  'playback-failed': '本场播放中断。',
  missing: '找不到房间。',
  unauthorized: '请使用已配对的浏览器，或以房主身份登录。',
  superseded: '此席位已在另一个页面打开。刷新可重新进入。',
};

function show(section) {
  if (section === 'signin') roomPresentation?.hide();
  byId('startup').hidden = true;
  for (const name of ['signin', 'home', 'room', 'pair']) byId(name).hidden = name !== section;
  byId('site-header').hidden = section === 'home' || section === 'pair' || (section === 'room' && roomMode === 'paired');
  if (section === 'signin') {
    pollVersion++;
    clearTimeout(pollTimer);
    stopPlayer();
    byId('invite-url').value = '';
  }
}

async function requestHeaders(path, body, cancellation) {
  try {
    const deadline = AbortSignal.timeout(12_000);
    return await fetch(apiOrigin + path, {
      credentials: 'include',
      ...(body !== undefined && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
      signal: cancellation ? AbortSignal.any([cancellation, deadline]) : deadline,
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

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function setStatus(state) {
  const status = byId('status');
  if (status.dataset.status === state && status.textContent) return;
  status.dataset.status = state;
  status.textContent = statusLabels[state];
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

function saveDraft(draft) {
  viewingDraft = draft;
  writeTabState(draftKey, draft);
}

function pageClaim() {
  if (!roomClaim) {
    const key = 'watch-party-seat:' + path;
    const previous = readTabState(key);
    const recoverable = typeof previous?.tabId === 'string' && uuidPattern.test(previous.tabId) &&
      Number.isSafeInteger(previous.generation) && previous.generation > 0 && previous.generation < Number.MAX_SAFE_INTEGER;
    const tabId = recoverable ? previous.tabId : crypto.randomUUID();
    const generation = recoverable ? previous.generation + 1 : 1;
    writeTabState(key, { tabId, generation });
    roomClaim = { tabId, generation, pageId: crypto.randomUUID() };
  }
  return roomClaim;
}

function stopPlayer() {
  fullscreen?.exit();
  player.stop();
  detachRtc();
}

function showTerminal(state) {
  setStatus(state);
  stopPlayer();
  byId('title').textContent = '观影房间';
  byId('source-detail').hidden = true;
  byId('host-tools').hidden = true;
  byId('invite-url').value = '';
  byId('request-code').hidden = true;
  retry.hidden = true;
  roomError.textContent = '';
}

function render(room) {
  if (room.status === 'ended') return showTerminal('ended');
  const waiting = visitor && ['queued', 'downloading', 'preparing', 'publishing'].includes(room.status);
  setStatus(waiting ? 'waiting' : room.status);
  byId('title').textContent = room.title || '观影房间';
  const detail = byId('source-detail');
  detail.textContent = [room.bvid, 'P' + room.part, room.partTitle].filter(Boolean).join(' · ');
  detail.hidden = false;
  setText(roomError, room.error?.message ?? '');
  failedAttempt = room.error?.retryable ? room.attempt : undefined;
  retry.hidden = visitor || !room.error?.retryable;
  setText(retry, room.status === 'media-expired' ? '重新导入' : '重试导入');
  publicMedia = room.mediaPublic;
  if (room.mediaUrl) {
    fullscreen ??= createPageFullscreen();
    player.load(room.mediaUrl, publicMedia);
  } else stopPlayer();
  if (!visitor) renderHostTools(room);
}

function pairedTerminal(state, room) {
  rtcState = undefined;
  rtcNeedsGesture = false;
  if (roomPresentation) {
    stopPlayer();
    const role = room?.role ?? pairedRoom?.role ?? terminalRoom?.role;
    pairedRoom = undefined;
    terminalRoom = { phase: 'terminal', status: state, label: statusLabels[state], role,
      title: room && state !== 'ended' ? room.title || room.bvid + ' · P' + room.part : '观影房间' };
    roomPresentation.show(terminalRoom);
    return;
  }
  showTerminal(state);
  byId('room-opening-actions').hidden = true;
  byId('rtc-controls').hidden = true;
  byId('room-preview').hidden = true;
  byId('room-signin').hidden = state !== 'unauthorized';
}

function formatRoomTime(seconds) {
  const whole = Math.floor(seconds);
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}

function renderPairedRoom(room) {
  roomMode = 'paired';
  if (roomPresentation) {
    if (room.status === 'ended') return pairedTerminal('ended', room);
    if (room.playback?.phase === 'expired') return pairedTerminal('room-expired', room);
    if (room.playbackTerminal) {
      return pairedTerminal(room.playbackTerminal === 'failed' ? 'playback-failed' : room.playbackTerminal, room);
    }
    terminalRoom = roomViewError = undefined;
    pairedRoom = room;
    failedAttempt = room.error?.retryable ? room.attempt : undefined;
    renderRtc(room);
    publishPairedRoom();
    return;
  }
  byId('site-header').hidden = true;
  byId('room').classList.add('paired-room');
  byId('room-banner').hidden = false;
  byId('room-role').textContent = room.role === 'host' ? '房主' : '访客';
  byId('room-home').href = room.role === 'host' ? '/' : '/pair';
  byId('back').hidden = room.role === 'guest';
  byId('room-signin').hidden = true;
  if (room.status === 'ended') return pairedTerminal('ended');
  if (room.playback?.phase === 'expired') {
    pairedTerminal('room-expired');
    setText(byId('title'), room.title || room.bvid + ' · P' + room.part);
    return;
  }
  if (room.playbackTerminal) {
    pairedTerminal(room.playbackTerminal === 'failed' ? 'playback-failed' : room.playbackTerminal);
    setText(byId('title'), room.title || room.bvid + ' · P' + room.part);
    return;
  }
  setStatus(room.status);
  setText(byId('title'), room.title || room.bvid + ' · P' + room.part);
  const detail = byId('source-detail');
  detail.hidden = !room.partTitle || room.partTitle === room.title;
  setText(detail, room.partTitle ?? '');
  setText(roomError, room.error?.message ?? '');
  failedAttempt = room.error?.retryable ? room.attempt : undefined;
  retry.hidden = room.role !== 'host' || !failedAttempt;
  const otherRole = room.role === 'host' ? 'guest' : 'host';
  const other = otherRole === 'guest' ? '访客' : '房主';
  setText(byId('presence-status'), room.presence[otherRole] ? other + '在线' : '等待' + other + '进入');
  byId('room-preview').hidden = false;
  const duration = byId('room-duration');
  duration.hidden = !Number.isFinite(room.duration);
  if (!duration.hidden) setText(duration, formatRoomTime(room.duration));
  renderRtc(room);
}

function detachRtc() {
  if (!rtcSelection) return;
  rtcSelection.connection?.detach();
  rtcSelection = rtcReport = undefined;
  if (roomPresentation) return;
  const preview = byId('room-preview');
  byId('rtc-video').hidden = true;
  preview.classList.remove('has-video');
}

function rtcActive(state = rtcState) {
  return state?.phase === 'playing' || state?.phase === 'paused';
}

function renderRtcPermission() {
  if (roomPresentation) return publishPairedRoom();
  const allow = byId('allow-opening');
  allow.hidden = !rtcNeedsGesture || !rtcState;
  allow.disabled = !(rtcSelection?.tracksReady && !rtcSelection.lost && !rtcSelection.authorizing);
}

function queueRtcReport(selected, action) {
  if (rtcSelection !== selected || (rtcActive() && action !== 'lost')) return;
  const { scope, proof } = selected.receiver;
  rtcReport = { action, revision: rtcState.revision, publication: scope.generation, proof };
  if (!pendingHostAction) scheduleRoomPoll();
}

function rtcLost(selected) {
  if (rtcSelection !== selected || selected.lost) return;
  selected.lost = true;
  selected.connection?.detach();
  if (!roomPresentation) {
    byId('rtc-video').hidden = true;
    byId('room-preview').classList.remove('has-video');
    setText(byId('presence-status'), '本端播放器连接已中断。');
  }
  renderRtcPermission();
  queueRtcReport(selected, 'lost');
}

async function authorizeRtc(selected, gesture) {
  if (!selected?.connection || selected.authorizing || selected.lost) return;
  selected.authorizing = true;
  if (roomPresentation) publishPairedRoom();
  else byId('allow-opening').disabled = true;
  try {
    await selected.connection.authorize({ gesture });
    if (rtcSelection !== selected || selected.lost) return;
    rtcNeedsGesture = false;
    selected.authorized = true;
    if (!roomPresentation) byId('allow-opening').hidden = true;
    queueRtcReport(selected, 'ready');
  } catch (error) {
    if (rtcSelection !== selected || selected.lost) return;
    if (error.name === 'NotAllowedError' && selected.connection.tracksPresent()) {
      rtcNeedsGesture = true;
      queueRtcReport(selected, 'permission-pending');
    } else rtcLost(selected);
  } finally {
    selected.authorizing = false;
    if (rtcSelection === selected) renderRtcPermission();
  }
}

function renderRtc(room) {
  const state = room.playback;
  const live = rtcActive(state);
  if (!state || state.seats[room.role] === 'idle' || state.unsupportedSource) rtcNeedsGesture = false;
  if (!state || state.revision !== rtcState?.revision || state.publication !== rtcState?.publication ||
      live && (!state.receiving || state.receiver && rtcSelection?.receiver.proof !== state.receiver.proof)) detachRtc();
  rtcState = state;
  if (!roomPresentation) {
    byId('room-opening-actions').hidden = !state;
    byId('rtc-controls').hidden = room.role !== 'host' || !state?.control;
  }
  if (!state) return;

  const { phase, receiver, control } = state;
  const host = room.role === 'host';
  const video = roomPresentation?.video ?? byId('rtc-video');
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
        onLoss: () => rtcLost(selected), opening: () => !rtcActive(), loadSdk: roomPresentation?.loadSdk,
      });
      if (!roomPresentation) {
        video.hidden = false;
        byId('room-preview').classList.add('has-video');
      }
      void selected.connection.tracksReady.then(() => {
        if (rtcSelection !== selected || selected.lost) return;
        selected.tracksReady = true;
        renderRtcPermission();
        if (!selected.connection.tracksPresent()) rtcLost(selected);
        else if (rtcNeedsGesture) queueRtcReport(selected, 'permission-pending');
        else void authorizeRtc(selected, false);
      }, () => rtcLost(selected));
    } catch {
      rtcLost(selected);
    }
  }
  if (roomPresentation) return;
  if (live) {
    byId('title').closest('.room-heading').before(byId('room-preview'));
    setText(byId('status'), statusLabels[phase]);
  }
  if (control && host) {
    setText(byId('rtc-toggle'), phase === 'paused' ? '播放' : '暂停');
    const blocked = Boolean(control.pending) || control.failure === 'unconfirmed';
    byId('rtc-toggle').disabled = blocked;
    byId('rtc-seek-button').disabled = blocked;
    byId('rtc-seek').max = room.duration;
    byId('rtc-seek').placeholder = String(control.position);
  }
  if (phase === 'parked') setText(byId('status'), statusLabels.parked);
  setText(byId('presence-status'), roomFeedback(room));
  const confirm = byId('confirm-opening');
  setText(confirm, openingLabel(room));
  confirm.hidden = !canResume(room) && !canConfirm(room);
  byId('cancel-opening').hidden = !host || !state.canCancel;
  renderRtcPermission();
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

function roomFeedback(room) {
  const host = room.role === 'host';
  const otherRole = host ? 'guest' : 'host';
  const other = host ? '访客' : '房主';
  const state = room.playback;
  if (!state) return room.presence[otherRole] ? other + '在线' : '等待' + other + '进入';
  const { phase, seats, failure, retiring, control } = state;
  if (phase === 'parked') {
    const saved = '已保存进度 ' + formatRoomTime(state.savedPosition);
    return host ? saved + '。' : saved + '，等待房主继续。';
  }
  const local = seats[room.role];
  const peer = seats[otherRole];
  const reconnecting = !rtcSelection?.tracksReady || rtcSelection.lost;
  const needsGesture = rtcNeedsGesture && (!roomPresentation || !reconnecting);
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
    : room.status === 'failed' ? '等待房主重试导入。'
    : phase === 'releasing' ? '两端已就绪，正在开播…'
    : rtcNeedsGesture ? '浏览器需要你允许播放。'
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
  if (!roomPresentation || !pairedRoom) return;
  if (error !== undefined) roomViewError = error;
  const room = pairedRoom;
  const state = room.playback;
  const viewing = rtcActive(state);
  const parkingPhase = state?.phase === 'parking' || state?.phase === 'parked' ? state.phase : undefined;
  const status = viewing ? state.phase : parkingPhase ?? room.status;
  const actions = roomActions(room);
  roomPresentation.show({
    phase: viewing ? 'viewing' : parkingPhase ?? 'opening',
    role: room.role, title: room.title || room.bvid + ' · P' + room.part,
    detail: room.partTitle, status, label: statusLabels[status],
    feedback: !viewing && rtcSelection?.lost ? '本端播放器连接已中断。' : roomFeedback(room),
    error: roomViewError || room.error?.message || '',
    duration: Number.isFinite(room.duration) ? room.duration : undefined,
    position: state?.control?.position, actions,
    openingLabel: actions.confirm || actions.resume ? openingLabel(room) : undefined,
    hasVideo: Boolean(rtcSelection?.connection && !rtcSelection.lost),
  });
}

function renderHostTools({ invitation, occupied, requests, id }) {
  byId('host-tools').hidden = false;
  const admissionStatus = occupied ? '访客已加入。'
    : requests.length ? '访客正在等待你的批准。'
    : invitation ? '分享邀请后，等待访客申请加入。'
    : '需要新邀请才能让访客申请加入。';
  setText(byId('admission-status'), admissionStatus);
  const invitationStatus = invitation ? '邀请有效至 ' + new Date(invitation.expiresAt).toLocaleTimeString()
    : '当前没有有效邀请。';
  setText(byId('invitation-status'), invitationStatus);
  const link = invitation ? location.origin + '/invite/' + id + '#' + invitation.token : '';
  if (byId('invite-url').value !== link) {
    byId('invite-url').value = link;
    actionMessage.textContent = '';
  }
  byId('invitation-link').hidden = !invitation;
  byId('share-invite').hidden = !invitation || occupied || !canShare;
  const copy = byId('copy-invite');
  copy.hidden = !invitation || occupied;
  copy.classList.toggle('secondary', canShare || requests.length > 0);
  byId('share-invite').classList.toggle('secondary', requests.length > 0);
  byId('generate-invite').hidden = Boolean(invitation) || occupied;
  byId('replace-invite').hidden = !invitation && !occupied;
  setText(byId('replace-invite'), invitation ? '更换邀请' : '生成邀请');
  byId('revoke-invite').hidden = !invitation;

  const requestIds = requests.map(request => request.id).join(',');
  if (requestIds === displayedRequests) return;
  displayedRequests = requestIds;
  byId('join-requests').replaceChildren(...requests.map(({ id }) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '批准访客' + (requests.length > 1 ? ' ' + id.slice(0, 8) : '');
    button.addEventListener('click', () => hostAction('approve', { requestId: id }, button));
    item.append(button);
    return item;
  }));
}

function renderVisitor(result) {
  if (result.state === 'approved') {
    byId('request-code').hidden = true;
    render(result.room);
  } else if (result.state === 'pending') {
    setStatus('pending');
    setText(roomError, '');
    const code = byId('request-code');
    code.textContent = '申请编号 ' + result.requestId.slice(0, 8) + '（有多个申请时可用于核对）';
    code.hidden = false;
  } else {
    showTerminal(result.state);
  }
  return ['pending', 'approved'].includes(result.state);
}

function schedulePoll(delay) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(refreshRoom, delay);
}

function scheduleRoomPoll() {
  const opening = ['preparing', 'receiving', 'releasing'].includes(rtcState?.phase);
  schedulePoll(rtcReport && !rtcActive() ? 0 : opening ? 200 : 1000);
}

function roomKeepsPolling(room) {
  return room.status !== 'ended' && room.playback?.phase !== 'expired' && (!room.playbackTerminal || room.playbackTerminal === 'ending');
}

function retireStaleVisitorJoin(join) {
  // The fragment can change before its hashchange event is dispatched.
  if (visitorJoin === join && location.hash === join.hash && !join.controller.signal.aborted) return false;
  join.controller.abort();
  return true;
}

function startVisitorJoin() {
  if (visitorJoin?.hash === location.hash && !visitorJoin.controller.signal.aborted) return;
  const previous = visitorJoin;
  const join = visitorJoin = { hash: location.hash, controller: new AbortController() };
  clearTimeout(previous?.timer);
  if (visitorPost?.join !== previous) previous?.controller.abort();
  refreshVisitor(join);
}

function visitorResponse(join, path, token) {
  const headers = requestHeaders(path, token ? { token } : undefined, join.controller.signal);
  if (!token) return headers;
  const post = { join };
  post.headers = headers.finally(() => {
    if (visitorPost === post) visitorPost = undefined;
    // Fetch processes the admission cookie at headers. Only the current join needs the body.
    retireStaleVisitorJoin(join);
  });
  visitorPost = post;
  return post.headers;
}

async function refreshVisitor(join) {
  // A superseded POST can already have created this visitor's identity on the server.
  // Let its cookie headers settle within the existing request deadline before sending the next join.
  if (visitorPost) await visitorPost.headers.catch(() => {});
  if (retireStaleVisitorJoin(join)) return;
  const token = join.hash.slice(1);
  try {
    const response = await visitorResponse(join, roomPath + '/join', token);
    if (retireStaleVisitorJoin(join)) return;
    const result = await readResponse(response);
    if (retireStaleVisitorJoin(join)) return;
    if (token) {
      history.replaceState(null, '', location.pathname);
      join.hash = location.hash;
    }
    if (renderVisitor(result)) join.timer = setTimeout(() => refreshVisitor(join), visitorPollMs);
  } catch (error) {
    if (retireStaleVisitorJoin(join)) return;
    if (error.status === 404) showTerminal('expired');
    else {
      roomError.textContent = error.message;
      join.timer = setTimeout(() => refreshVisitor(join), 2000);
    }
  }
}

async function refreshRoom(claim = false) {
  clearTimeout(pollTimer);
  const version = ++pollVersion;
  try {
    const report = claim ? undefined : rtcReport;
    const action = claim ? '/open' : report ? '/playback' : roomMode === 'paired' ? '/presence' : '';
    const room = await request(roomPath + action, claim ? pageClaim() : action ? { ...report, binding } : undefined);
    if (version !== pollVersion) return;
    if (rtcReport === report) rtcReport = undefined;
    if (room.role) {
      if (room.binding) binding = room.binding;
      renderPairedRoom(room);
    } else {
      roomMode = 'legacy';
      roomPresentation?.hide();
      render(room);
    }
    if (roomKeepsPolling(room)) scheduleRoomPoll();
  } catch (error) {
    if (version !== pollVersion) return;
    if (error.status === 401) return pairedTerminal('unauthorized');
    if (error.status === 409) return pairedTerminal('superseded');
    if (error.status === 404) {
      return roomPresentation ? pairedTerminal('missing') : showTerminal('missing');
    }
    if (roomPresentation && roomMode !== 'legacy') {
      if (pairedRoom) publishPairedRoom(error.message);
      else roomPresentation.show(terminalRoom
        ? { ...terminalRoom, error: error.message }
        : { phase: 'loading', error: error.message });
    } else roomError.textContent = error.message;
    pollTimer = setTimeout(() => refreshRoom(claim), 2000);
  }
}

async function hostAction(action, body, button, message = actionMessage) {
  if (pendingHostAction || button?.disabled) return;
  const projected = !button;
  const pending = pendingHostAction = { button };
  pollVersion++;
  clearTimeout(pollTimer);
  if (projected) publishPairedRoom('');
  else {
    button.disabled = true;
    message.textContent = '';
  }
  let resume = true;
  let feedback;
  try {
    const room = await request(roomPath + '/' + action, roomMode === 'paired' ? { ...body, binding } : body);
    if (pendingHostAction !== pending) return;
    if (button) button.disabled = false;
    if (roomMode === 'paired') renderPairedRoom(room);
    else render(room);
    if (room.playbackConflict) feedback = '播放状态已更新，请重试。';
    resume = roomKeepsPolling(room);
  } catch (error) {
    if (pendingHostAction !== pending) return;
    if (button) button.disabled = false;
    if (roomMode === 'paired' && [401, 409].includes(error.status)) {
      resume = false;
      pairedTerminal(error.status === 401 ? 'unauthorized' : 'superseded');
    } else if (error.status === 401) {
      resume = false;
      show('signin');
    } else {
      feedback = error.message;
    }
  } finally {
    if (pendingHostAction === pending) {
      pendingHostAction = undefined;
      if (projected) publishPairedRoom(feedback);
      else if (feedback) message.textContent = feedback;
      if (resume) scheduleRoomPoll();
    }
  }
}

function openHostPage() {
  show(roomPath ? 'room' : 'home');
  if (roomPath) {
    roomPresentation?.show({ phase: 'loading' });
    refreshRoom(true);
  }
}

byId('room-signin').addEventListener('click', () => show('signin'));

byId('source').addEventListener('input', () => {
  if (viewingDraft && byId('source').value.trim() !== viewingDraft.url) saveDraft(null);
});

sourceForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = sourceForm.querySelector('button');
  if (button.disabled) return;
  const input = byId('source');
  button.disabled = true;
  input.readOnly = true;
  byId('source-error').textContent = '';
  const url = input.value.trim();
  if (viewingDraft?.url !== url || typeof viewingDraft.requestId !== 'string' || !uuidPattern.test(viewingDraft.requestId)) {
    saveDraft({ url, requestId: crypto.randomUUID() });
  }
  try {
    const created = await request('/api/paired-rooms', viewingDraft);
    saveDraft(null);
    input.value = '';
    location.assign('/rooms/' + created.id);
  } catch (error) {
    if ([400, 409].includes(error.status)) saveDraft(null);
    if (error.status === 401) show('signin');
    else if ([404, 405].includes(error.status)) {
      setText(byId('source-error'), '当前服务器版本不支持搭档观影。链接已保留，请在服务恢复后重试。');
    } else byId('source-error').textContent = error.message;
  } finally {
    input.readOnly = false;
    button.disabled = false;
  }
});

retry.addEventListener('click', () => hostAction('retry', { attempt: failedAttempt }, retry, roomError));
function sendRtcOpening(action, button) {
  if (!rtcState || pendingHostAction) return;
  if (action === 'resume' && (rtcState.phase !== 'parked' || !rtcState.canResume)) return;
  if (action === 'confirm' || action === 'resume') {
    rtcReceiver ??= createRtcReceiver();
    void rtcReceiver.prime(roomPresentation?.video ?? byId('rtc-video')).catch(() => {});
  }
  void hostAction('playback', { action, revision: rtcState.revision }, button, roomError);
}

for (const [id, action] of [['confirm-opening', 'confirm'], ['cancel-opening', 'cancel']]) {
  byId(id).addEventListener('click', event => {
    const command = action === 'confirm' && rtcState?.phase === 'parked' ? 'resume' : action;
    sendRtcOpening(command, event.currentTarget);
  });
}
byId('allow-opening').addEventListener('click', () => { if (rtcSelection?.tracksReady) void authorizeRtc(rtcSelection, true); });
function sendRtcControl(action, button, fields = {}) {
  if (!rtcState?.control) return;
  void hostAction('playback', {
    action, commandId: crypto.randomUUID(), publication: rtcState.publication,
    controlRevision: rtcState.control.revision, ...fields,
  }, button, roomError);
}

byId('rtc-toggle').addEventListener('click', event => {
  sendRtcControl(rtcState?.phase === 'paused' ? 'play' : 'pause', event.currentTarget);
});
byId('rtc-seek-form').addEventListener('submit', event => {
  event.preventDefault();
  const position = byId('rtc-seek').valueAsNumber;
  if (Number.isFinite(position)) sendRtcControl('seek', byId('rtc-seek-button'), { position });
});
byId('rtc-end').addEventListener('click', event => sendRtcControl('end', event.currentTarget));
for (const [id, action] of [
  ['generate-invite', 'generate'], ['replace-invite', 'generate'], ['revoke-invite', 'revoke'],
]) {
  const button = byId(id);
  button.addEventListener('click', () => hostAction('invitation', { action }, button));
}
async function copyInvitation() {
  const input = byId('invite-url');
  const link = input.value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    if (input.value === link) actionMessage.textContent = '已复制邀请。';
  } catch {
    if (input.value !== link) return;
    byId('room-management').open = true;
    input.focus();
    input.select();
    actionMessage.textContent = '请复制已选中的邀请链接。';
  }
}

byId('copy-invite').addEventListener('click', copyInvitation);
byId('share-invite').addEventListener('click', async () => {
  const link = byId('invite-url').value;
  if (!link) return;
  try {
    await navigator.share({ title: 'B 站一起看', url: link });
  } catch (error) {
    if (error.name !== 'AbortError' && byId('invite-url').value === link) await copyInvitation();
  }
});
for (const id of ['end-room', 'end-after-playback']) {
  byId(id).addEventListener('click', event => {
    const message = publicMedia
      ? '结束后邀请和房间内的播放会停止。公开视频链接在对象删除前仍可访问。确定结束？'
      : '结束房间后，邀请和视频访问将立即失效。确定结束？';
    if (confirm(message)) {
      hostAction('end', {}, event.currentTarget, id === 'end-after-playback' ? byId('end-room-message') : actionMessage);
    }
  });
}

const pairingDialog = byId('pairing-tools');
const pairingEntry = '/api/pairing/entry';
const pairingAttemptKey = 'watch-party-pairing-attempt';
let pairingState;
let pairingTimer;
let pairingVersion = 0;
let pairingActionPending = false;
let entryTimer;
let entryVersion = 0;

function renderPairing(state) {
  pairingState = state;
  const labels = {
    unpaired: '还没有配对的搭档。',
    invited: '请让搭档在自己的浏览器中打开邀请链接。',
    pending: '申请编号 ' + state.requestId?.slice(0, 8) + '，请核对后批准。',
    paired: '已配对。搭档可收藏固定入口，下次直接进入最新观影。',
  };
  setText(byId('pairing-status'), labels[state.state]);
  byId('invite-pairing').hidden = state.state === 'paired';
  setText(byId('invite-pairing'), state.state === 'unpaired' ? '生成配对邀请' : '更换配对邀请');
  byId('approve-pairing').hidden = state.state !== 'pending';
  byId('revoke-pairing').hidden = state.state === 'unpaired';
  setText(byId('revoke-pairing'), state.state === 'paired' ? '撤销配对' : '撤销邀请');
  const url = location.origin + '/pair';
  const link = state.state === 'invited' ? url + '#' + state.token : state.state === 'paired' ? url : '';
  byId('pairing-link').hidden = !link;
  if (byId('pairing-url').value !== link) {
    byId('pairing-url').value = link;
    setText(byId('pairing-copy-status'), '');
  }
}

async function refreshPairing(body) {
  clearTimeout(pairingTimer);
  const version = ++pairingVersion;
  try {
    const state = await request('/api/pairing', body);
    if (version !== pairingVersion || !pairingDialog.open) return;
    renderPairing(state);
    setText(byId('pairing-error'), '');
  } catch (error) {
    if (version !== pairingVersion || !pairingDialog.open) return;
    if (error.status === 401) {
      pairingDialog.close();
      return show('signin');
    }
    setText(byId('pairing-error'), error.message);
  }
  if (version === pairingVersion && pairingDialog.open) pairingTimer = setTimeout(refreshPairing, 1500);
}

byId('open-pairing').addEventListener('click', () => {
  pairingDialog.showModal();
  refreshPairing();
});
pairingDialog.addEventListener('close', () => {
  pairingVersion++;
  clearTimeout(pairingTimer);
});
for (const [id, action] of [
  ['invite-pairing', 'invite'], ['approve-pairing', 'approve'], ['revoke-pairing', 'revoke'],
]) {
  const button = byId(id);
  button.addEventListener('click', async () => {
    if (pairingActionPending) return;
    pairingActionPending = true;
    button.disabled = true;
    try {
      await refreshPairing(action === 'approve' ? { action, requestId: pairingState.requestId } : { action });
    } finally {
      button.disabled = false;
      pairingActionPending = false;
    }
  });
}
byId('copy-pairing').addEventListener('click', async () => {
  const input = byId('pairing-url');
  const link = input.value;
  try {
    await navigator.clipboard.writeText(link);
    if (input.value === link) setText(byId('pairing-copy-status'), '链接已复制。');
  } catch {
    if (input.value !== link) return;
    input.focus();
    input.select();
    setText(byId('pairing-copy-status'), '请复制已选中的链接。');
  }
});

async function enterPairing() {
  clearTimeout(entryTimer);
  const version = ++entryVersion;
  const hash = location.hash;
  const token = location.hash.slice(1);
  const current = () => entryVersion === version && location.hash === hash;
  const status = byId('entry-status');
  const errorMessage = byId('entry-error');
  try {
    let body;
    if (token) {
      const saved = readTabState(pairingAttemptKey);
      const attemptId = saved?.token === token && typeof saved.attemptId === 'string' &&
        uuidPattern.test(saved.attemptId) ? saved.attemptId : crypto.randomUUID();
      body = { token, attemptId };
      writeTabState(pairingAttemptKey, body);
    }
    const entry = await request(pairingEntry, body);
    if (!current()) return;
    if (token) {
      history.replaceState(null, '', path);
      writeTabState(pairingAttemptKey, null);
    }
    setText(errorMessage, '');
    if (entry.state === 'paired' && entry.roomId) {
      location.replace('/rooms/' + entry.roomId);
      return;
    }
    if (entry.state === 'pending') {
      setText(status, '等待房主批准配对。申请编号 ' + entry.requestId.slice(0, 8) + '。');
    } else if (entry.state === 'paired') {
      setText(status, '已配对，等待房主新建观影。可收藏此入口。');
    } else {
      setText(status, '此浏览器尚未配对，请向房主索取配对邀请。');
      return;
    }
  } catch (error) {
    if (!current()) return;
    if (error.status === 409) {
      setText(status, '请向房主索取新的配对邀请。');
      setText(errorMessage, error.message);
      return;
    }
    setText(errorMessage, error.message);
  }
  entryTimer = setTimeout(enterPairing, 1500);
}

async function connect() {
  try {
    const fragment = location.hash;
    const enrollment = new URLSearchParams(fragment.slice(1)).get('host-enrollment');
    if (enrollment !== null) {
      try {
        await request('/api/session', { enrollment });
      } catch (error) {
        if (error.status !== 401) throw error;
      }
      if (location.hash === fragment) history.replaceState(history.state, '', location.pathname + location.search);
    }
    await request('/api/session');
    openHostPage();
  } catch (error) {
    if (error.status === 401) show('signin');
    else {
      byId('startup').textContent = error.message;
      setTimeout(connect, 2000);
    }
  }
}

function onRoomPageHide() {
  if (rtcSelection && !rtcActive()) {
    rtcLost(rtcSelection);
    if (rtcReport) void fetch(apiOrigin + roomPath + '/playback', {
      method: 'POST', credentials: 'include', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...rtcReport, binding }),
    }).catch(() => {});
  }
  detachRtc();
  if (roomPresentation) {
    if (pendingHostAction?.button) pendingHostAction.button.disabled = false;
    pendingHostAction = undefined;
  }
  pollVersion++;
  clearTimeout(pollTimer);
}

function onRoomPageShow(event) {
  const showingRoom = roomPresentation ? byId('signin').hidden : !byId('room').hidden;
  if (!event.persisted || !showingRoom) return;
  if (rtcActive()) publishPairedRoom();
  refreshRoom(!roomMode || (roomMode === 'paired' && !binding));
}

function onRoomVisibility() {
  if (document.hidden && rtcSelection?.authorized && !rtcActive()) rtcLost(rtcSelection);
}

function startRoom(presentation) {
  roomPresentation = presentation;
  openHostPage();
  window.addEventListener('pagehide', onRoomPageHide);
  window.addEventListener('pageshow', onRoomPageShow);
  document.addEventListener?.('visibilitychange', onRoomVisibility);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    onRoomPageHide();
    window.removeEventListener('pagehide', onRoomPageHide);
    window.removeEventListener('pageshow', onRoomPageShow);
    document.removeEventListener('visibilitychange', onRoomVisibility);
    if (roomPresentation) {
      stopPlayer();
      roomPresentation = pairedRoom = terminalRoom = roomViewError = rtcState = roomMode = binding = undefined;
      rtcNeedsGesture = false;
    }
  };
}

function performRoomAction(action, position) {
  if (action === 'sign-in' && terminalRoom?.status === 'unauthorized') {
    show('signin');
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
      if (Number.isFinite(position)) sendRtcControl('seek', undefined, { position });
      break;
  }
}

function startLegacyApp() {
  if (visitor) {
    byId('back').hidden = true;
    show('room');
    window.addEventListener('hashchange', startVisitorJoin);
    startVisitorJoin();
  } else if (path === '/pair') {
    show('pair');
    window.addEventListener('hashchange', enterPairing);
    enterPairing();
  } else if (roomPath) {
    startRoom();
  } else {
    const draft = readTabState(draftKey);
    if (typeof draft?.url === 'string') {
      viewingDraft = draft;
      byId('source').value = draft.url;
    }
    window.addEventListener('hashchange', () => {
      if (location.hash.startsWith('#host-enrollment=')) void connect();
    });
    connect();
  }
}

// The static candidate supplies the Room view and SDK explicitly.
if (!document.querySelector('meta[name="watch-web-candidate"]')) startLegacyApp();

export { startRoom, performRoomAction, startLegacyApp };
