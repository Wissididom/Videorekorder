const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PX_PER_MINUTE = 5;
const DAY_STARTS_AT = 5; // o'clock, as in printed TV guides

const $ = (selector) => document.querySelector(selector);
const view = $('#view');
const dialog = $('#dialog');

let channels = [];
let recordings = [];
let guideUpdated = 0;
let askForPictures = false;
let day = startOfDay(0);

/** Builds an element. Text always goes through textContent, so guide data cannot inject HTML. */
function h(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children.flat().filter((c) => c != null && c !== false));
  return element;
}

const time = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
const date = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const channelOf = (id) => channels.find((c) => c.id === id);
const fullTitle = (p) => [p.title, p.subtitle].filter(Boolean).join(' – ');

function startOfDay(offset) {
  const d = new Date();
  // Shortly after midnight still counts as yesterday's schedule.
  if (d.getHours() < DAY_STARTS_AT) d.setDate(d.getDate() - 1);
  d.setDate(d.getDate() + offset);
  d.setHours(DAY_STARTS_AT, 0, 0, 0);
  return d.getTime();
}

function toast(text) {
  $('#toast').textContent = text;
  $('#toast').classList.add('visible');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $('#toast').classList.remove('visible'), 4000);
}

async function api(path, method = 'GET', body) {
  const response = await fetch(`/api/${path}`, { method, body: body && JSON.stringify(body) });
  const data = await response.json();
  if (response.status === 401 && path !== 'login') showLogin();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/** Runs a button's action, then refreshes what is on screen. */
const action = (work, message) => async () => {
  try {
    await work();
    dialog.close();
    if (message) toast(message);
    await render();
  } catch (error) {
    toast(error.message);
  }
};

const recordingOf = (p) => recordings.find((r) => r.channel_id === p.channelId && r.start === p.start);

// ---------- Login ----------

let locked = false;

function setLocked(value) {
  locked = value;
  document.body.classList.toggle('locked', value);
  if (value) $('#logout').hidden = true;
}

function showLogin() {
  if (locked) return; // keep what is being typed
  setLocked(true);
  dialog.close();
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  view.replaceChildren(h('form', {
    className: 'login',
    onsubmit: async (event) => {
      event.preventDefault();
      try {
        await api('login', 'POST', { password: password.value });
        setLocked(false);
        await render();
      } catch (error) {
        toast(error.message);
        password.select();
      }
    },
  }, h('h2', { textContent: 'Log in' }), h('label', {}, 'Password', password), h('button', { className: 'primary', textContent: 'Log in' })));
  password.focus();
}

$('#logout').onclick = async () => {
  await api('logout', 'POST').catch((error) => toast(error.message));
  await render();
};

// ---------- Guide ----------

async function guideView() {
  const to = day + 24 * HOUR;
  const programmes = Map.groupBy(await api(`guide?from=${day}&to=${to}`), (p) => p.channelId);
  const width = 24 * 60 * PX_PER_MINUTE;
  const x = (ms) => ((ms - day) / MINUTE) * PX_PER_MINUTE;
  const now = Date.now();

  const track = (...children) => {
    const element = h('div', { className: 'track' }, ...children, h('div', { className: 'now' }));
    element.style.width = `${width}px`;
    return element;
  };

  const show = (p) => {
    const left = Math.max(0, x(p.start));
    const button = h('button', { className: 'show', title: `${time(p.start)} ${fullTitle(p)}`, onclick: () => openProgramme(p) },
      h('span', { textContent: p.title }),
      h('small', { textContent: `${time(p.start)} ${p.subtitle || p.category}` }));
    button.style.left = `${left}px`;
    button.style.width = `${Math.max(4, Math.min(width, x(p.stop)) - left - 2)}px`;
    button.dataset.stop = p.stop;
    button.classList.toggle('planned', recordingOf(p) != null);
    return button;
  };

  const hours = Array.from({ length: 24 }, (_, i) => {
    const label = h('span', { className: 'hour', textContent: time(day + i * HOUR) });
    label.style.left = `${i * 60 * PX_PER_MINUTE}px`;
    return label;
  });
  const grid = h('div', { className: 'grid' },
    h('div', { className: 'row hours' }, h('div', { className: 'name' }), track(hours)),
    channels.map((c) => h('div', { className: 'row' },
      h('button', {
        className: 'name', textContent: c.name, title: `Watch ${c.name} live`,
        onclick: () => openLive(c, programmes.get(c.id)?.find((p) => p.start <= Date.now() && p.stop > Date.now())),
      }),
      track(programmes.has(c.id) ? programmes.get(c.id).map(show) : h('span', {
        className: 'empty muted', textContent: guideUpdated ? 'No guide data. Use “Record by time”.' : 'The guide is being downloaded…',
      })))));

  const scrollTo = (ms) => { grid.scrollLeft = x(ms) - 60; };
  const primeTime = () => new Date(day).setHours(20, 15, 0, 0);
  const days = [-1, 0, 1, 2, 3].map((offset) => {
    const start = startOfDay(offset);
    return h('button', {
      textContent: offset === 0 ? 'Today' : date(start), className: start === day ? 'current' : '',
      onclick: () => { day = start; guideView.scroll = null; render(); },
    });
  });
  view.replaceChildren(h('div', { className: 'guide' },
    h('div', { className: 'actions' }, days,
      h('button', { textContent: 'Now', onclick: () => {
        day = startOfDay(0);
        guideView.scroll = null;
        render();
      } }),
      h('button', { textContent: '20:15', onclick: () => scrollTo(primeTime()) }),
      h('button', { textContent: 'Record by time…', onclick: openManual })),
    grid));
  updateNow();

  if (guideView.scroll) grid.scrollTo(...guideView.scroll);
  else scrollTo(now > day && now < to ? now : primeTime());
  grid.onscroll = () => { guideView.scroll = [grid.scrollLeft, grid.scrollTop]; };
}

/** Moves the line that marks the current time, and fades programmes that have ended. */
function updateNow() {
  const now = Date.now();
  for (const line of document.querySelectorAll('.now')) {
    line.hidden = now < day || now > day + 24 * HOUR;
    line.style.left = `${((now - day) / MINUTE) * PX_PER_MINUTE}px`;
  }
  for (const show of document.querySelectorAll('.show')) show.classList.toggle('past', Number(show.dataset.stop) < now);
}

/** The picture of a programme, or a button that loads it, depending on the settings. */
function picture(p) {
  const image = () => h('img', {
    src: `/api/channels/${encodeURIComponent(p.channelId)}/programmes/${p.start}/image`,
    alt: '',
    onerror() { this.replaceWith(askForPictures ? h('p', { className: 'muted', textContent: 'The picture could not be loaded.' }) : ''); },
  });
  if (!askForPictures) return image();
  return h('div', { className: 'actions' }, h('button', {
    textContent: 'Show picture', title: 'The recorder fetches it from the provider of the programme guide',
    onclick() { this.parentElement.replaceWith(image()); },
  }));
}

async function openProgramme(p) {
  try {
    recordings = await api('recordings'); // may have started or finished since the page was drawn
  } catch (error) {
    if (!locked) toast(`Could not load: ${error.message}`);
    return;
  }
  const channel = channelOf(p.channelId);
  const existing = recordingOf(p);
  const now = Date.now();
  const recordable = p.stop > now - channel.rewindMinutes * MINUTE;
  const missed = p.start < now - channel.rewindMinutes * MINUTE;
  let hint = '';
  if (!recordable) hint = 'This programme is over and can no longer be recorded.';
  else if (!existing && missed) hint = 'The beginning is no longer available; the recording will be incomplete.';
  else if (!existing && p.start < now) hint = 'Already started, but it can still be recorded from the beginning.';

  dialog.className = '';
  dialog.replaceChildren(
    h('h2', { textContent: p.title }),
    p.subtitle && h('div', { textContent: p.subtitle }),
    h('div', { className: 'muted', textContent:
      [channel.name, `${date(p.start)}, ${time(p.start)}–${time(p.stop)}`, p.category, p.episode].filter(Boolean).join(' · ') }),
    p.image && picture(p),
    hint && h('p', { className: 'muted', textContent: hint }),
    h('div', { className: 'actions' },
      p.start <= now && p.stop > now && h('button', { textContent: 'Watch live', onclick: () => openLive(channel, p) }),
      existing?.status === 'scheduled' && h('button', { className: 'primary', textContent: 'Cancel recording',
        onclick: action(() => api(`recordings/${existing.id}`, 'DELETE'), 'Recording cancelled') }),
      existing?.status === 'recording' && h('button', { textContent: 'Stop and keep',
        onclick: action(() => api(`recordings/${existing.id}/stop`, 'POST'), 'Recording stopped') }),
      existing && existing.status !== 'failed'
        ? h('a', { className: 'button', href: '#recordings', textContent: 'Go to recording', onclick: () => dialog.close() })
        : recordable && h('button', { className: 'primary', textContent: 'Record',
          onclick: action(() => api('recordings', 'POST', { channelId: p.channelId, start: p.start }), 'Recording added') }),
      h('button', { textContent: 'Record every episode',
        onclick: action(() => api('rules', 'POST', { title: p.title, channelId: p.channelId }), `Every “${p.title}” on ${channel.name} will be recorded`) }),
      h('button', { textContent: 'Close', onclick: () => dialog.close() })),
    h('p', { className: 'description', textContent: p.description }));
  if (!dialog.open) dialog.showModal();
}

/** Shows what a sender is broadcasting right now; `programme` is what the guide says about it. */
function openLive(channel, programme) {
  const problem = h('p', { className: 'status failed', hidden: true });
  const fail = (text) => { problem.textContent = text; problem.hidden = false; };
  const url = `/api/channels/${encodeURIComponent(channel.id)}/live`;
  const video = h('video', { src: url, controls: true, autoplay: true });
  video.onended = () => fail('The stream was interrupted.');
  video.onerror = async () => {
    // The player doesn't say why, so ask the server.
    const check = new AbortController();
    const response = await fetch(url, { signal: check.signal }).catch(() => null);
    fail(response && !response.ok ? (await response.json()).error : 'Your browser can’t play this sender. Recording it may still work.');
    check.abort();
  };
  dialog.className = 'video';
  dialog.replaceChildren(h('h2', { textContent: `${channel.name} live` }),
    programme && h('div', { className: 'muted', textContent: `${fullTitle(programme)} · ${time(programme.start)}–${time(programme.stop)}` }),
    video, problem,
    h('div', { className: 'actions' },
      programme && h('button', { textContent: 'Details and recording', onclick: () => { stopVideo(); openProgramme(programme); } }),
      h('button', { textContent: 'Close', onclick: () => dialog.close() })));
  if (!dialog.open) dialog.showModal();
}

/** Removing a player is not enough, it would keep loading in the background. */
function stopVideo() {
  const video = dialog.querySelector('video');
  if (!video) return;
  video.onerror = null;
  video.removeAttribute('src');
  video.load();
}

/** For channels without guide data. */
function openManual() {
  const local = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
  const next = Math.ceil(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
  const channel = h('select', {}, channels.map((c) => h('option', { value: c.id, textContent: c.name })));
  const title = h('input', { placeholder: 'Recording' });
  const start = h('input', { type: 'datetime-local', value: local(next), required: true });
  const stop = h('input', { type: 'datetime-local', value: local(next + HOUR), required: true });
  const save = action(() => api('recordings', 'POST', {
    channelId: channel.value, title: title.value, start: new Date(start.value).getTime(), stop: new Date(stop.value).getTime(),
  }), 'Recording added');
  dialog.className = '';
  dialog.replaceChildren(h('h2', { textContent: 'Record by time' }),
    h('form', { onsubmit: (event) => { event.preventDefault(); save(); } },
      h('label', {}, 'Channel', channel), h('label', {}, 'Title', title), h('label', {}, 'Start', start), h('label', {}, 'End', stop),
      h('div', { className: 'actions' },
        h('button', { className: 'primary', textContent: 'Record' }),
        h('button', { type: 'button', textContent: 'Close', onclick: () => dialog.close() }))));
  dialog.showModal();
}

// ---------- Lists ----------

const page = (...children) => view.replaceChildren(h('div', { className: 'page' }, ...children));

async function searchView(text) {
  const found = await api(`search?q=${encodeURIComponent(text)}`);
  page(h('h2', { textContent: `Results for “${text}”` }),
    h('p', { className: 'muted', textContent: found.length ? `${found.length} upcoming programmes` : 'Nothing found in the current guide.' }),
    found.map((p) => h('div', { className: 'item' },
      h('div', {}, h('strong', { textContent: fullTitle(p) }),
        h('div', { className: 'muted', textContent: `${channelOf(p.channelId).name} · ${date(p.start)}, ${time(p.start)}–${time(p.stop)}` })),
      h('button', { textContent: recordingOf(p) ? 'Planned' : 'Details', onclick: () => openProgramme(p) }))));
}

const STATUS = {
  scheduled: 'Planned', recording: '● Recording', finishing: 'Finishing', done: 'Ready', partial: 'Incomplete', failed: 'Failed',
};

function play(r) {
  dialog.className = 'video';
  dialog.replaceChildren(h('h2', { textContent: fullTitle(r) }),
    h('video', { src: `/api/recordings/${r.id}/video`, controls: true, autoplay: true }),
    h('div', { className: 'actions' }, h('button', { textContent: 'Close', onclick: () => dialog.close() })));
  dialog.showModal();
}

function recordingsView() {
  const remove = (r) => {
    if (r.file && !confirm(`Delete “${fullTitle(r)}” and its video file?`)) return;
    action(() => api(`recordings/${r.id}`, 'DELETE'))();
  };
  const item = (r) => h('div', { className: 'item' },
    h('div', {},
      h('strong', { textContent: fullTitle(r) }),
      h('div', { className: 'muted', textContent: `${r.channel_name} · ${date(r.start)}, ${time(r.start)}–${time(r.stop)}` }),
      h('div', { className: `status ${r.status}`, textContent:
        [STATUS[r.status], r.size && `${(r.size / 1e9).toFixed(2)} GB`, r.file?.endsWith('.mkv') && 'browsers can’t play this format, download it', r.error,
          r.expires && `Will be deleted on ${date(r.expires)}`, r.keep === 1 && 'Kept until you delete it'].filter(Boolean).join(' · ') })),
    h('div', { className: 'actions' },
      r.file?.endsWith('.mp4') && h('button', { textContent: 'Play', onclick: () => play(r) }),
      r.file && h('a', { className: 'button', textContent: 'Download', href: `/api/recordings/${r.id}/video?download` }),
      r.status === 'recording' && channelOf(r.channel_id) && h('button', { textContent: 'Watch live', onclick: () => openLive(channelOf(r.channel_id)) }),
      r.status === 'recording' && h('button', { textContent: 'Stop and keep', onclick: action(() => api(`recordings/${r.id}/stop`, 'POST')) }),
      (r.expires || r.keep === 1) && h('button', { textContent: r.keep ? 'Don’t keep' : 'Keep',
        onclick: action(() => api(`recordings/${r.id}/keep`, 'POST', { keep: !r.keep })) }),
      h('button', { textContent: r.status === 'scheduled' ? 'Cancel' : 'Delete', onclick: () => remove(r) })));

  const pending = recordings.filter((r) => ['scheduled', 'recording', 'finishing'].includes(r.status)).reverse();
  const finished = recordings.filter((r) => !pending.includes(r));
  page(
    !recordings.length && h('p', {}, 'Nothing here yet. Pick a programme in the ', h('a', { href: '#guide', textContent: 'guide' }), ' to record it.'),
    pending.length > 0 && h('h2', { textContent: 'Running and planned' }), pending.map(item),
    finished.length > 0 && h('h2', { textContent: 'Finished' }), finished.map(item));
}

async function seriesView() {
  const rules = await api('rules');
  page(h('h2', { textContent: 'Series' }),
    h('p', { className: 'muted', textContent: 'Every programme with this title on this channel is recorded. Add one with “Record every episode” in the guide.' }),
    rules.map((rule) => {
      const planned = recordings.filter((r) => r.rule_id === rule.id && r.status === 'scheduled').length;
      return h('div', { className: 'item' },
        h('div', {}, h('strong', { textContent: rule.title }),
          h('div', { className: 'muted', textContent: `${channelOf(rule.channel_id)?.name ?? rule.channel_id} · ${planned} planned` })),
        h('button', { textContent: 'Remove', onclick: action(() => api(`rules/${rule.id}`, 'DELETE'), 'Series removed; finished recordings are kept') }));
    }));
}

// ---------- Navigation ----------

async function render() {
  if (locked) return;
  const [name, argument] = (location.hash.slice(1) || 'guide').split('/');
  for (const link of document.querySelectorAll('nav a')) link.classList.toggle('current', link.hash === `#${name}`);
  try {
    const [info, list] = await Promise.all([api('channels'), api('recordings')]);
    ({ channels, guideUpdated, askForPictures } = info);
    $('#logout').hidden = !info.hasLogin;
    recordings = list;
    if (name === 'recordings') recordingsView();
    else if (name === 'series') await seriesView();
    else if (name === 'search') await searchView(decodeURIComponent(argument ?? ''));
    else await guideView();
  } catch (error) {
    if (!locked) toast(`Could not load: ${error.message}`);
  }
}

$('#search').onkeydown = (event) => {
  const text = event.target.value.trim();
  if (event.key === 'Enter' && text) location.hash = `search/${encodeURIComponent(text)}`;
};
dialog.onclose = () => {
  stopVideo();
  dialog.replaceChildren();
};
// Clicking next to a dialog closes it. Its margin also counts as the dialog itself, hence the comparison of positions,
// and a press that began inside (selecting text) doesn't count. Forms stay open, to not lose what was entered.
const isOutside = (event) => {
  const box = dialog.getBoundingClientRect();
  return event.target === dialog
    && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
};
let pressedOutside = false;
dialog.onpointerdown = (event) => { pressedOutside = isOutside(event); };
dialog.onclick = (event) => {
  if (pressedOutside && isOutside(event) && !dialog.querySelector('form')) dialog.close();
};
addEventListener('hashchange', render);
render();
setInterval(updateNow, 10_000);
// Browsers slow down timers in background tabs, so catch up on return.
document.addEventListener('visibilitychange', updateNow);
setInterval(() => {
  const waitingForGuide = !guideUpdated;
  if (!locked && !dialog.open && (waitingForGuide || location.hash === '#recordings')) render();
}, 5000);
