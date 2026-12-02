import { projectUrl, publishableKey, missions, scenarios, criteria } from './settings.js';

const app = document.querySelector('#app');
const home = document.querySelector('#home');
const fullscreen = document.querySelector('#fullscreen');
const connection = document.querySelector('#connection');
const notice = document.querySelector('#message');

const storage = 'wlc-teamwork-room-v1';
let db;
let room;
let view = 'home';
let team = 'A';
let questions = [];
let scores = [];
let answers = [];
let observations = [];
let codes = {};
let currentFeedback;
let channel;
let poll;
let pendingRefresh;
let dataVersion = 0;
let noticeTimer;
let busy = false;

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

async function data(request) {
  const result = await request;
  if (result.error) throw result.error;
  return result.data;
}

async function account() {
  if (!db) {
    if (!window.supabase) throw Error('The classroom connection could not load. Refresh the page to try again.');
    db = window.supabase.createClient(projectUrl, publishableKey, {
      auth: { storageKey: 'wlc-teamwork-device-v1', detectSessionInUrl: false },
    });
  }
  const { session } = await data(db.auth.getSession());
  if (!session) await data(db.auth.signInAnonymously());
}

function notify(text, type = 'error') {
  clearTimeout(noticeTimer);
  notice.textContent = text;
  notice.dataset.type = type;
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, type === 'error' ? 9000 : 3000);
}

function errorText(error) {
  if (!navigator.onLine) return 'This screen is offline. Reconnect and try again.';
  if (/failed to fetch|network/i.test(error.message)) return 'Could not reach the classroom. Check the connection and try again.';
  return error.message || 'Something went wrong. Please try again.';
}

async function action(control, operation) {
  if (busy) return;
  busy = true;
  clearTimeout(noticeTimer);
  notice.hidden = true;
  if (control) control.disabled = true;
  try {
    await operation();
  } catch (error) {
    notify(errorText(error));
  } finally {
    if (control) control.disabled = false;
    busy = false;
  }
}

function connectStatus(label, ok = false) {
  connection.textContent = label;
  connection.classList.toggle('connected', ok);
  connection.hidden = !label;
}

function setView(next, focus = true) {
  view = next;
  home.hidden = next === 'home';
  render();
  if (focus) {
    const heading = app.querySelector('h1, h2');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function saveRoom(value) {
  localStorage.setItem(storage, JSON.stringify(value));
}

function priorRoom() {
  try {
    const saved = JSON.parse(localStorage.getItem(storage));
    if (saved && Date.parse(saved.expiresAt) > Date.now()) return saved;
  } catch {
    localStorage.removeItem(storage);
  }
  return null;
}

function stopFeed() {
  clearInterval(poll);
  if (channel) void db.removeChannel(channel);
  channel = null;
  pendingRefresh = null;
}

function closed(snapshot = room) {
  return snapshot?.closed || (snapshot?.expiresAt && Date.parse(snapshot.expiresAt) <= Date.now());
}

async function enter(next) {
  stopFeed();
  room = next;
  team = next.team || 'A';
  scores = [];
  answers = [];
  observations = [];
  codes = {};
  currentFeedback = null;
  saveRoom(next);

  try {
    await account();
    questions = await data(db.from('studio_questions').select('id,mission,prompt,options,kind').order('id'));
    if (!questions.length) throw Error('The activities could not be loaded. Please try again.');
    await refresh(next);
    if (next.mode === 'host' && !closed()) {
      codes = await data(db.rpc('studio_get_codes', { p_session: next.id })) || {};
    }
  } catch (error) {
    room = null;
    connectStatus('');
    throw error;
  }
  setView(next.mode === 'team' ? 'play' : 'host');
  subscribe(next);
}

function subscribe(snapshot) {
  if (closed(snapshot)) return;
  const filter = 'session_id=eq.' + snapshot.id;
  const update = () => {
    void refresh(snapshot).catch(() => {
      if (room === snapshot) connectStatus('Reconnecting…');
    });
  };
  channel = db.channel('studio:' + snapshot.id)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'studio_scores', filter }, update)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'studio_observations', filter }, update)
    .on('postgres_changes', {
      event: 'UPDATE', schema: 'public', table: 'studio_sessions', filter: 'id=eq.' + snapshot.id,
    }, update)
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') update();
    });
  poll = setInterval(update, 4000);
}

function refresh(snapshot = room) {
  const version = dataVersion;
  if (pendingRefresh?.snapshot === snapshot && pendingRefresh.version === version) return pendingRefresh.task;

  const task = (async () => {
    const filter = (table, fields) => data(db.from(table).select(fields).eq('session_id', snapshot.id));
    const [state, nextScores, nextAnswers, nextObservations] = await Promise.all([
      data(db.from('studio_sessions').select('closed').eq('id', snapshot.id).maybeSingle()),
      filter('studio_scores', 'team,joined,answered,correct,score'),
      filter('studio_answers', 'team,question_id,choice,correct'),
      filter('studio_observations', 'team,scenario,ratings'),
    ]);
    if (room !== snapshot || version !== dataVersion) return;
    if (!state) throw Error('This room is unavailable. Start a new room or ask for a fresh team link.');

    const wasClosed = snapshot.closed;
    snapshot.closed = state.closed || Boolean(closed(snapshot));
    scores = nextScores;
    answers = nextAnswers;
    observations = nextObservations;
    connectStatus(snapshot.closed ? 'Session ended' : 'Connected', !snapshot.closed);

    if (snapshot.closed && !wasClosed) {
      stopFeed();
      if (view === 'play' || view === 'observe') setView(snapshot.mode === 'board' ? 'host' : 'play');
      else if (snapshot.mode) render();
    } else {
      updateScores();
      updateHostResults();
    }
  })();
  pendingRefresh = { snapshot, version, task };
  void task.finally(() => {
    if (pendingRefresh?.task === task) pendingRefresh = null;
  }).catch(() => {});
  return task;
}

async function start(shared) {
  await account();
  const result = await data(db.rpc('studio_start_room', { p_shared: shared }));
  await enter({ id: result.session_id, expiresAt: result.expires_at, mode: shared ? 'board' : 'host' });
}

async function join(code) {
  if (!/^[A-F0-9]{12}$/.test(code)) throw Error('Enter the 12-character team code shown by the host.');
  await account();
  const result = await data(db.rpc('studio_join_team', { p_code: code }));
  await enter({
    id: result.session_id, expiresAt: result.expires_at || new Date(Date.now() + 21600000).toISOString(),
    mode: 'team', team: result.team,
  });
}

function button(label, act, style = '') {
  return '<button type="button" data-action="' + act + '" class="' + style + '">' + label + '</button>';
}

function scoreCards() {
  const total = questions.length;
  return ['A', 'B'].map((crew) => {
    const score = scores.find((entry) => entry.team === crew);
    const count = score?.answered || 0;
    const points = Number(score?.score || 0).toLocaleString('en-GB', { maximumFractionDigits: 2 });
    return `<article class="score ${crew.toLowerCase()}">
      <h3>Team ${crew}</h3><strong>${points}</strong><span class="muted"> / 600 pts</span>
      <progress max="${total}" value="${count}" aria-label="Team ${crew} progress"></progress>
      <p class="muted">${score?.joined ? count + ' of ' + total + ' answered' : 'Waiting to join'}</p>
    </article>`;
  }).join('');
}

function updateScores() {
  const panel = document.querySelector('#scores');
  if (panel) panel.innerHTML = scoreCards();
}

function renderHome() {
  connectStatus('');
  app.innerHTML = `<section class="hero">
    <h1>Great films.<br><em>Greater teams.</em></h1>
    <p>Two teams take on teamwork, leadership and conflict resolution in a Creative Media production crew.</p>
    <div class="actions">
      ${button('Start on one whiteboard', 'start-board')}
      ${button('Connect separate screens', 'start-paired', 'secondary')}
      ${button('Join a team', 'join', 'secondary')}
      ${priorRoom() ? button('Resume this screen', 'resume', 'secondary') : ''}
    </div>
  </section>`;
}

function renderJoin(code = '') {
  app.innerHTML = `<section class="panel formpanel">
    <h2>Join a team</h2>
    <p>Enter the code for your team, or open the link from the host.</p>
    <form id="join-form">
      <label for="team-code">Team code</label>
      <input id="team-code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false"
        maxlength="20" value="${escape(code)}" required>
      <div class="actions"><button type="submit">Join team</button></div>
    </form>
  </section>`;
}

function joinLink(code) {
  return new URL('#join=' + encodeURIComponent(code), location.href.split('#')[0]).href;
}

function renderCodes() {
  return ['A', 'B'].map((crew) => `<article class="mission">
    <h3>Team ${crew} join code</h3>
    <p class="code"><code>${escape(codes[crew])}</code></p>
    <div class="actions">${button('Copy Team ' + crew + ' link', 'copy-' + crew, 'secondary smallbtn')}</div>
    <label class="visually-hidden" for="link-${crew}">Team ${crew} join link</label>
    <input class="join-link" id="link-${crew}" type="url" readonly value="${escape(joinLink(codes[crew]))}">
  </article>`).join('');
}

function renderHost() {
  const shared = room.mode === 'board';
  const ended = closed();
  const playing = shared && !ended;
  app.innerHTML = `<section aria-label="Classroom">
    <h2>${ended ? 'Final score' : shared ? 'Teamwork on one whiteboard' : 'Live classroom scoreboard'}</h2>
    <p>${ended ? 'This session is finished.' : shared
      ? 'Choose the team taking its turn. Each team keeps its own progress.'
      : 'Give each team its own link or code. Keep this screen open for live scores.'}</p>
    <div id="scores" class="scores">${scoreCards()}</div>
    ${playing ? `<div class="actions classroom-actions">
      ${button('Play as Team A', 'play-A')}
      ${button('Play as Team B', 'play-B')}
    </div>` : ''}
    ${!shared && !ended ? `<details class="panel join-panel"><summary>Team join codes and links</summary>
      <div class="grid">${renderCodes()}</div>
    </details>` : ''}
    <details class="panel results"><summary>Review answers and observations</summary><div id="host-results"></div></details>
    <div class="actions classroom-actions">
      ${ended ? button('Return home', 'home', 'secondary') : button('End session', 'confirm-close', 'danger')}
    </div>
    <dialog id="end-dialog" class="panel"><h3>End this session?</h3>
      <p>Both teams will see their final scores. Further answers will be closed.</p>
      <div class="actions">${button('Keep playing', 'cancel-close', 'secondary')}${button('End session', 'close', 'danger')}</div>
    </dialog>
  </section>`;
  updateHostResults();
}

function updateHostResults() {
  const results = document.querySelector('#host-results');
  if (!results) return;
  const content = ['A', 'B'].map((crew) => {
    const rows = answers.filter((item) => item.team === crew).sort((a, b) => a.question_id - b.question_id);
    const notes = observations.filter((item) => item.team === crew);
    const rowsHtml = rows.map((item) => {
      const question = questions.find((entry) => entry.id === item.question_id);
      return `<tr><td>${escape(question?.prompt)}</td><td>${escape(question?.options[item.choice])}</td>
        <td class="${item.correct ? 'ok' : 'no'}">${item.correct ? 'Correct' : 'Incorrect'}</td></tr>`;
    }).join('');
    return `<section><h3>Team ${crew}</h3>
      ${rowsHtml ? `<div class="tablewrap"><table aria-label="Team ${crew} answers">
        <thead><tr><th>Question</th><th>Answer</th><th>Result</th></tr></thead><tbody>${rowsHtml}</tbody>
      </table></div>` : '<p class="muted">No answers yet.</p>'}
      ${notes.map((note) => `<h4>${escape(note.scenario)}</h4><ul class="ratings-list">${criteria.map((label, i) =>
        '<li>' + escape(label) + ' · ' + escape(note.ratings[i]) + '/5</li>').join('')}</ul>`).join('')}
    </section>`;
  }).join('');
  if (results.dataset.last !== content) {
    results.dataset.last = content;
    results.innerHTML = content;
  }
}

function activeQuestion() {
  const completed = new Set(answers.filter((answer) => answer.team === team).map((answer) => answer.question_id));
  return questions.find((question) => !completed.has(question.id));
}

function outcome() {
  if (scores.length !== 2) return '';
  const [a, b] = ['A', 'B'].map((crew) => Number(scores.find((score) => score.team === crew)?.score || 0));
  return a === b ? 'The teams are tied.' : 'Team ' + (a > b ? 'A' : 'B') + ' leads on points.';
}

function renderPlay() {
  const ended = closed();
  const q = currentFeedback?.question || activeQuestion();
  if (ended || !q) {
    app.innerHTML = `<section class="panel">
      <h2>${ended ? 'Final score' : 'Team ' + team + ' completed all four challenges'}</h2>
      <div id="scores" class="scores">${scoreCards()}</div>
      ${ended ? '<p>' + outcome() + '</p>' : '<p>Compare your choices, then try the conflict role-play and observation activity.</p>'}
      <div class="actions">
        ${!ended ? button('Role-play observation', 'observe') : ''}
        ${room.mode === 'board' ? button('Classroom scoreboard', 'host', 'secondary') : ''}
      </div>
    </section>`;
    return;
  }

  const drag = q.kind === 'sort' || q.kind === 'match';
  const mission = missions[q.mission - 1];
  const missionQuestions = questions.filter((question) => question.mission === q.mission);
  const position = missionQuestions.findIndex((question) => question.id === q.id) + 1;
  const options = q.options.map((option, i) => {
    const feedback = currentFeedback?.result;
    const correct = feedback?.answer === i;
    const chosen = feedback?.choice === i;
    const label = correct ? 'Correct answer' : chosen ? 'Your choice' : '';
    return `<button class="option${correct ? ' right' : chosen ? ' wrong' : ''}" type="button"
      data-option="${i}" ${feedback ? 'disabled' : ''}>
      <span class="letter" aria-hidden="true">${String.fromCharCode(65 + i)}</span><span>${escape(option)}
      ${label ? '<small class="answer-label">' + label + '</small>' : ''}</span>
    </button>`;
  }).join('');

  app.innerHTML = `<section>
    <div class="split activity-nav">
      <span class="chip connected">Team ${team}</span>
      ${room.mode === 'board' ? button('Classroom scoreboard', 'host', 'secondary smallbtn') : ''}
      ${q.mission === 4 ? button('Role-play observation', 'observe', 'secondary smallbtn') : ''}
    </div>
    <div id="scores" class="scores">${scoreCards()}</div>
    <section class="panel">
      <p class="small">Challenge ${q.mission} of ${missions.length} · ${position} of ${missionQuestions.length}</p>
      <h2>${mission.title}</h2>
      <p class="muted">${mission.instruction}</p>
      <div class="question" ${drag && !currentFeedback ? 'id="drag-card" draggable="true"' : ''}>${escape(q.prompt)}</div>
      <div class="options">${options}</div>
      ${currentFeedback ? `<div class="feedback ${currentFeedback.result.correct ? '' : 'bad'}" role="status">
        <strong>${currentFeedback.result.correct ? 'Correct' : 'Review this one'}</strong>
        <p>${escape(currentFeedback.result.explanation)}</p>
        ${button(activeQuestion() ? 'Next question' : 'View results', 'next')}
      </div>` : ''}
    </section>
  </section>`;
  const card = document.querySelector('#drag-card');
  if (card) enableDrag(card, q);
  if (currentFeedback) app.querySelector('[data-action="next"]').focus({ preventScroll: true });
}

function enableDrag(card, question) {
  const targets = [...app.querySelectorAll('[data-option]')];
  function clearTarget() { targets.forEach((target) => target.classList.remove('drop')); }

  card.addEventListener('dragstart', (event) => {
    event.dataTransfer.setData('application/x-teamwork-card', String(question.id));
    event.dataTransfer.effectAllowed = 'move';
  });
  card.addEventListener('dragend', clearTarget);
  for (const target of targets) {
    target.addEventListener('dragover', (event) => {
      if (!event.dataTransfer.types.includes('application/x-teamwork-card')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      clearTarget();
      target.classList.add('drop');
    });
    target.addEventListener('dragleave', () => target.classList.remove('drop'));
    target.addEventListener('drop', (event) => {
      event.preventDefault();
      clearTarget();
      if (event.dataTransfer.getData('application/x-teamwork-card') === String(question.id)) {
        void selectOption(target);
      }
    });
  }

  let dragPointer;
  const targetAt = (event) => document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-option]');
  card.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    card.setPointerCapture(event.pointerId);
    dragPointer = event.pointerId;
    card.classList.add('dragging');
  });
  card.addEventListener('pointermove', (event) => {
    if (event.pointerId !== dragPointer) return;
    clearTarget();
    targetAt(event)?.classList.add('drop');
  });
  function endTouch(event) {
    if (event.pointerId !== dragPointer) return;
    dragPointer = undefined;
    card.classList.remove('dragging');
    clearTarget();
    const target = event.type === 'pointerup' ? targetAt(event) : null;
    if (target) void selectOption(target);
  }
  card.addEventListener('pointerup', endTouch);
  card.addEventListener('pointercancel', endTouch);
  card.addEventListener('lostpointercapture', endTouch);
}

async function selectOption(target) {
  if (view !== 'play' || currentFeedback || closed() || target.disabled) return;
  const question = activeQuestion();
  if (!question) return;
  await action(target, async () => {
    const params = { p_session: room.id, p_question: question.id, p_choice: Number(target.dataset.option) };
    const shared = room.mode === 'board';
    if (shared) params.p_team = team;
    const result = await data(db.rpc(shared ? 'studio_board_answer' : 'studio_submit_answer', params));
    dataVersion += 1;
    if (closed()) return;
    if (!answers.some((row) => row.team === team && row.question_id === question.id)) {
      answers.push({ team, question_id: question.id, choice: result.choice, correct: result.correct });
    }
    currentFeedback = { question, result };
    renderPlay();
    void refresh().catch(() => connectStatus('Reconnecting…'));
  });
}

function renderObserve(index = 0) {
  const scenario = scenarios[index];
  const saved = observations.find((item) => item.team === team && item.scenario === scenario.title);
  app.innerHTML = `<section class="panel">
    <h2>Team ${team} · Role-play observation</h2>
    <p>One learner takes the role. The rest of the team watches for the six behaviours below and discusses what they would do.</p>
    <p>Use <strong>Creative Media Project Conflict</strong> in <a href="https://go.bodyswaps.co/" target="_blank" rel="noopener noreferrer">Bodyswaps</a>, or act out a scenario in the room.</p>
    <label for="scenario">Scenario</label>
    <select id="scenario">${scenarios.map((item, i) =>
      '<option value="' + i + '"' + (i === index ? ' selected' : '') + '>' + item.title + '</option>').join('')}</select>
    <p class="scenario-detail">${scenario.detail}</p>
    <p>Rate each behaviour from 1 (needs practice) to 5 (strong). What did the learner say that helped? What could they try next?</p>
    <form id="observation-form" data-scenario="${index}">
      ${criteria.map((criterion, i) => `<fieldset>
        <legend>${criterion}</legend>
        <div class="rating">${[1, 2, 3, 4, 5].map((value) => `<label>
          <input type="radio" name="rating-${i}" value="${value}" required
            ${saved?.ratings[i] === value ? 'checked' : ''}><span>${value}</span>
        </label>`).join('')}</div>
      </fieldset>`).join('')}
      <div class="actions"><button type="submit">Save observation</button>${button('Back to activities', 'back-play', 'secondary')}</div>
    </form>
  </section>`;
}

function render() {
  if (view === 'home') renderHome();
  else if (view === 'join') renderJoin();
  else if (view === 'host') renderHost();
  else if (view === 'play') renderPlay();
  else if (view === 'observe') renderObserve();
}

function goHome() {
  stopFeed();
  room = null;
  setView('home');
}

app.addEventListener('click', (event) => {
  const control = event.target.closest('button');
  if (!control || busy) return;
  const act = control.dataset.action;
  if (control.dataset.option !== undefined) {
    void selectOption(control);
    return;
  }
  if (act === 'start-board' || act === 'start-paired') {
    void action(control, () => start(act === 'start-board'));
  } else if (act === 'join') {
    setView('join');
    document.querySelector('#team-code').focus();
  } else if (act === 'resume') {
    const saved = priorRoom();
    if (saved) void action(control, () => enter(saved));
  } else if (act === 'host') {
    currentFeedback = null;
    setView('host');
  } else if (act === 'play-A' || act === 'play-B') {
    team = act.at(-1);
    currentFeedback = null;
    setView('play');
  } else if (act === 'next' || act === 'back-play') {
    if (act === 'next') currentFeedback = null;
    setView('play');
  } else if (act === 'observe') {
    setView('observe');
  } else if (act === 'copy-A' || act === 'copy-B') {
    const crew = act.at(-1);
    const field = document.querySelector('#link-' + crew);
    void action(control, async () => {
      try {
        await navigator.clipboard.writeText(field.value);
        notify('Team ' + crew + ' link copied.', 'success');
      } catch {
        field.focus();
        field.select();
        notify('Copy the selected link to share it.', 'success');
      }
    });
  } else if (act === 'confirm-close') {
    document.querySelector('#end-dialog').showModal();
  } else if (act === 'cancel-close') {
    document.querySelector('#end-dialog').close();
  } else if (act === 'close') {
    void action(control, async () => {
      const snapshot = room;
      await data(db.rpc('studio_close_session', { p_session: snapshot.id }));
      dataVersion += 1;
      // A realtime notification can remove the dialog before the response arrives.
      document.querySelector('#end-dialog')?.close();
      await refresh(snapshot);
    });
  } else if (act === 'home') {
    goHome();
  }
});

app.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  const values = new FormData(form);
  const control = event.submitter;
  if (form.id === 'join-form') {
    void action(control, () => join(String(values.get('code')).replace(/[-\s]/g, '').toUpperCase()));
  } else if (form.id === 'observation-form') {
    void action(control, async () => {
      const scenario = scenarios[Number(form.dataset.scenario)].title;
      const ratings = criteria.map((_, i) => Number(values.get('rating-' + i)));
      const params = { p_session: room.id, p_scenario: scenario, p_ratings: ratings };
      const shared = room.mode === 'board';
      if (shared) params.p_team = team;
      await data(db.rpc(shared ? 'studio_board_observation' : 'studio_save_observation', params));
      dataVersion += 1;
      void refresh().catch(() => connectStatus('Reconnecting…'));
      notify('Observation saved', 'success');
    });
  }
});

app.addEventListener('change', (event) => {
  if (event.target.id === 'scenario') {
    renderObserve(Number(event.target.value));
    document.querySelector('#scenario').focus({ preventScroll: true });
  }
});

home.addEventListener('click', () => { if (!busy) goHome(); });
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener('click', () => {
  void action(fullscreen, () => document.fullscreenElement
    ? document.exitFullscreen() : document.documentElement.requestFullscreen());
});
document.addEventListener('fullscreenchange', () => {
  fullscreen.textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
});
window.addEventListener('offline', () => { if (room && !closed()) connectStatus('Offline'); });
window.addEventListener('online', () => {
  if (room && !closed()) void refresh().catch(() => connectStatus('Reconnecting…'));
});

const sharedCode = new URLSearchParams(location.hash.slice(1)).get('join')?.toUpperCase();
if (sharedCode) {
  history.replaceState(null, '', location.pathname + location.search);
  setView('join', false);
  renderJoin(sharedCode);
  void action(document.querySelector('#join-form button'), () => join(sharedCode));
} else {
  setView('home', false);
}
