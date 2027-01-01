/**
 * The practice screens, shared by the window (page.html) and the panel inside TradingView
 * (embed-page.js); they differ only in `api`. mountPanel is sent to the page as its own source, so
 * it must not use anything outside itself.
 */
export const PANEL_CSS = `#tvrp{--bg:#fff;--fg:#171717;--card:#fff;--line:#ddd;--muted:#666;--accent:#f3f3f3;--warn:#fff4d6;--bad:#fde8e8;color-scheme:light}
#tvrp.dark{--bg:#161616;--fg:#eee;--card:#1e1e1e;--line:#3a3a3a;--muted:#aaa;--accent:#2a2a2a;--warn:#3d3318;--bad:#42201f;color-scheme:dark}
#tvrp{color:var(--fg);font:14px/1.55 system-ui;text-align:left}
#tvrp *{box-sizing:border-box}
#tvrp h2{font-size:16px;margin:0 0 4px}#tvrp h3{font-size:13px;margin:14px 0 6px}
#tvrp button,#tvrp input{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:0;text-align:left}
#tvrp button{cursor:pointer}#tvrp button:hover:enabled{background:var(--accent)}
#tvrp button:disabled{opacity:.5;cursor:default}
#tvrp button[aria-pressed=true]{border-color:var(--fg);box-shadow:inset 0 0 0 1px var(--fg)}
#tvrp button.go{background:var(--fg);color:var(--bg);text-align:center;width:100%;font-weight:600;margin-top:14px}
#tvrp button.go:hover:enabled{background:var(--fg);opacity:.85}
#tvrp button.plain{width:100%;text-align:center;margin-top:8px}
#tvrp input{width:100%;margin-top:6px}
#tvrp .m{color:var(--muted);font-size:12.5px}
#tvrp .col{display:grid;gap:6px}#tvrp .row{display:flex;flex-wrap:wrap;gap:6px}
#tvrp dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:10px 0}#tvrp dt{color:var(--muted)}#tvrp dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
#tvrp .note{border-radius:8px;padding:8px 10px;margin-top:8px;background:var(--warn)}
#tvrp .error{background:var(--bad)}
#tvrp ul{margin:6px 0;padding-left:18px}
#tvrp .item{border-top:1px solid var(--line);padding:8px 0}
`;

// app: the element to draw in; api(name, body) resolves to { ok, data }; lost: shown when it rejects.
export function mountPanel(app, { api, lost, repoll = false }) {
  const EVENTS = {
    selection_day: () => '選股日收盤：這檔你要做嗎？',
    pivot: e => `股價碰到樞紐 ${num(e.level)}`,
    stop: e => `股價碰到停損 ${num(e.level)}`,
    target_2r: e => `股價到 2R 目標 ${num(e.level)}`,
    day5_below_cost: () => '進場第 5 天收盤低於成本',
    below_ema50: () => '收盤跌破 50 日均線',
    fill: e => `你的${e.side === 'sell' ? '賣單' : '買單'}成交：${num(e.qty)} 股 @ ${num(e.price)}` + (e.bars_late ? `（晚了 ${e.bars_late} 根 15 分 K 才發現）` : ''),
    trade_closed: () => '一筆交易平倉了',
    quiet: () => '連續 10 天沒有事情發生',
    end: () => '已經看滿 60 個交易日',
    replay_closed: () => '重播被關掉了，只能結束這題',
    time_budget: () => '快轉時間到了，先停在這裡；可以再按一次繼續',
    jump_overshot: () => '快轉超過了預定停下的地方',
    unsupported_short: () => '偵測到做空；這個練習只支援做多',
  };
  const EXITS = { stop: '停損', breakeven_stop: '成本停損', early_exit: '第 5 天沒站上成本，提早出場', exit_rest: '收盤跌破 50 日均線', sell_half: '到 2R 賣一半', window_end: '看滿 60 天仍持有，用收盤估', data_end: '資料結束仍持有，用收盤估' };
  const DIFFER_NOTE = '這一題的樞紐或狀態可能和當時 app 顯示的不同。';

  let S = null;
  let busy = false;
  let message = null;
  let progress = null; // the date a running fast-forward has reached
  let shownPage = '';
  const ui = { task: 'next', target: 3, decision: null, reason: null, own: '', key: '', confirmEnd: false };

  const num = v => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '—');
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      // A script of the page cannot press a button for the user.
      if (k === 'onclick' || k === 'oninput') node[k] = e => { if (e.isTrusted) v(e); };
      else if (v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false));
    return node;
  }
  const button = (label, onclick, props = {}) => el('button', { type: 'button', onclick, ...props }, label);
  const pick = (label, on, onclick, props = {}) => button(label, onclick, { 'aria-pressed': String(on), ...props });
  const rows = (list, props) => el('dl', props, list.map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
  // Three groups: stacked in a narrow panel, side by side in a docked one.
  const columns = (...groups) => groups.map((g, i) => el('div', { class: `c${i + 1}` }, g));
  const working = () => (progress ? `快轉中：已到 ${progress}` : '快轉中…');

  // One request at a time; every button is disabled until it answers.
  async function act(name, body) {
    if (busy) return;
    busy = true;
    message = null;
    progress = null;
    render();
    // The window has no push: it reads the local files while a fast-forward runs.
    const follow = repoll && name === 'next' ? setInterval(async () => {
      try {
        const { ok, data } = await api('state');
        if (ok && busy && data.active) { progress = data.active.reached; render(); }
      } catch { /* the action's own answer reports it */ }
    }, 2000) : null;
    try {
      const { ok, data } = await api(name, body);
      if (data.state) S = data.state;
      if (!ok) message = { text: data.error, incomplete: data.can_incomplete ? body : null };
    } catch {
      message = { text: lost };
    }
    clearInterval(follow);
    busy = false;
    progress = null;
    render();
  }

  async function load() {
    try {
      const { ok, data } = await api('state');
      if (!ok) { app.textContent = data.error; return; }
      S = data;
      render();
      // Only the local program is asked again, while an action started elsewhere is still running.
      if (repoll && S.busy) setTimeout(load, 2000);
    } catch {
      app.textContent = lost;
    }
  }

  function startScreen() {
    const active = S.active;
    const head = [el('h2', {}, '今天練什麼？'),
      el('div', { class: 'm' }, `已做過個股 ${S.finished_count}／${S.total} 題`)];
    if (active) {
      return columns(head, el('div', { class: 'note' }, `${active.id}（第 ${active.number}／${S.total} 題）還沒存檔。`),
        button('接著上次那一題', () => act('show', { screen: 'stop' }), { class: 'go', disabled: off() }));
    }
    const task = ui.task === 'again' && !S.again.length ? 'next' : ui.task;
    const option = (id, title, sub, disabled) => pick([el('b', {}, title), el('br'), el('span', { class: 'm' }, sub)],
      task === id, () => { ui.task = id; render(); }, { disabled: disabled || off() });
    const tasks = [el('h3', {}, '任務'), el('div', { class: 'col' },
      option('next', '個股：做或不做', S.next ? `下一題是第 ${S.next.number}／${S.total} 題` : '20 題都做過了', !S.next),
      option('nq', 'NQ1!：現在該進攻還是防守', '準備中', true),
      S.again.length ? option('again', '重練想再練的題', `${S.again.join('、')}（舊紀錄保留）`) : null)];
    return columns(head, tasks, [el('h3', {}, '份量'), el('div', { class: 'row' }, [[1, '1 題'], [3, '3 題'], [null, '做到我停']]
      .map(([v, label]) => pick(label, ui.target === v, () => { ui.target = v; render(); }, { disabled: off() }))),
      button(off() ? working() : '開始', () => act('start', { mode: task, target: ui.target, fresh: true }),
        { class: 'go', disabled: off() || (task === 'next' && !S.next) })]);
  }

  const off = () => busy || !!S?.busy;

  function choices(a) {
    if (a.ended) return { list: [], reasons: [] };
    if (a.position) return { list: ['續抱', '減碼', '出場', '停損往上移'], reasons: ['走勢正常', '轉弱了', '到目標了', '跌破停損'] };
    if (a.exited || a.passed) return { list: ['看後續', '結束這題'], reasons: [] };
    const reasons = ['收縮夠緊', '量縮', '離樞紐太遠', '停損太寬', '趨勢不對'];
    if (a.events.some(e => e.type === 'pivot')) return { list: ['已經買了', '這次不買'], reasons };
    return { list: ['突破樞紐才買', '先觀察', '不做這檔'], reasons };
  }

  function stopScreen() {
    const a = S.active;
    const key = `${a.attempt_id}#${a.stop_number}`;
    // Nothing is ever chosen in advance.
    if (ui.key !== key) Object.assign(ui, { key, decision: null, reason: null, own: '', confirmEnd: false });
    const nth = S.done + 1;
    const { list, reasons } = choices(a);
    const base = a.position ? a.position.average : a.pivot;
    const distance = base > 0 ? `（距${a.position ? '均價' : '樞紐'} ${((a.stop_price - base) / base * 100).toFixed(1)}%）` : '';
    const reasonText = () => (ui.reason === '自己寫' ? ui.own : ui.reason) || undefined;
    const body = () => ({ attempt_id: a.attempt_id, stop_number: a.stop_number, decision: ui.decision || undefined, reason: reasonText() });
    const facts = [
      el('h2', {}, `第 ${nth}${S.target ? `／${S.target}` : ''} 題 · ${a.id}`),
      el('div', { class: 'm' }, `題庫第 ${a.number}／${S.total} 題 · ${a.date}`),
      el('ul', {}, a.events.map(e => el('li', {}, (EVENTS[e.type] || (() => e.type))(e)))),
      rows([['日期', a.date], ['收盤', num(a.close)], ['樞紐價', num(a.pivot)], ['停損', `${num(a.stop_price)}${distance}`],
        ['目前倉位', a.position ? `${num(a.position.qty)} 股，均價 ${num(a.position.average)}` : (a.exited ? '已出場' : '沒有倉位')]], { class: 'facts' }),
      a.warnings.map(w => el('div', { class: 'note' }, `注意：${w}`)),
    ];
    const choice = [], rest = [];
    if (list.length) {
      choice.push(el('h3', {}, '決定（必選）'), el('div', { class: 'col' },
        list.map(d => pick(d, ui.decision === d, () => { ui.decision = d; ui.confirmEnd = false; render(); }, { disabled: off() }))),
      el('div', { class: 'm' }, '要下單請在 TradingView 的下單面板按，這裡只記決定。'));
    }
    if (reasons.length) {
      rest.push(el('h3', {}, '主要理由（可不填）'), el('div', { class: 'row' }, [...reasons, '自己寫'].map(r =>
        pick(r === '自己寫' ? '自己寫…' : r, ui.reason === r, () => { ui.reason = ui.reason === r ? null : r; render(); }, { disabled: off() }))));
      if (ui.reason === '自己寫') rest.push(el('input', { maxlength: '500', placeholder: '你的理由', value: ui.own, oninput: e => { ui.own = e.target.value; } }));
    }
    const go = (label, run, needs = true) => button(off() ? working() : label, run, { class: 'go', disabled: off() || (needs && !ui.decision) });
    if (ui.decision === '不做這檔') {
      rest.push(go('直接結算', () => act('finish', body())), go('繼續看它後來怎樣', () => act('next', body())));
    } else if (ui.decision === '結束這題') {
      rest.push(go('結束這題', () => act('finish', body())));
    } else if (list.length) {
      rest.push(go('快轉到下一個關鍵點', () => act('next', body())));
    }
    rest.push(el('div', { class: 'acts' },
      button(a.remembered ? '已記下：這題不列入統計' : '我記得這段行情', () => act('remember', body()), { class: 'plain', disabled: off() || a.remembered }),
      button(ui.confirmEnd ? '再按一次：結束並存檔' : '結束這題', () => {
        if (ui.confirmEnd || !list.length) return act('finish', body());
        ui.confirmEnd = true;
        render();
      }, { class: 'plain', disabled: off() }),
      button('回首頁', () => act('show', { screen: 'start' }), { class: 'plain', disabled: off() })));
    return columns(facts, choice, rest);
  }

  const mineText = m => (m.kind === 'r' ? `${m.r > 0 ? '+' : ''}${m.r}R${m.estimated ? `（未出場，用 ${m.as_of} 收盤估）` : ''}` : m.text);
  function ruleText(r) {
    if (!r.available) return '讀不到這一題的規則答案';
    if (!r.triggered) return '沒有觸發';
    return `${r.r > 0 ? '+' : ''}${r.r}R${r.still_open ? '（未出場，估值）' : ''}`;
  }

  function resultScreen() {
    const r = S.result;
    const left = S.mode === 'again' ? S.again_left : !!S.next;
    const more = left && (!S.target || S.done < S.target);
    return columns([
      el('h2', {}, '這一題結束'),
      el('div', { class: 'm' }, `${r.id} · ${r.symbol} · 選股日 ${r.date} · 已存檔`),
      r.differs ? el('div', { class: 'note' }, DIFFER_NOTE) : null,
      r.complete ? null : el('div', { class: 'note' }, '這筆紀錄不完整：最後一個停點之後的成交沒有記到。'),
      r.remembered ? el('div', { class: 'note' }, '你標了記得這段行情，這題不列入統計。') : null,
      el('h3', {}, '過程'), rows(r.process.map(p => [p.label, p.value])),
    ], [
      el('h3', {}, '實際成交'), r.fills.text ? el('div', {}, r.fills.text)
        : rows(r.fills.rows.map(f => [`${f.date} ${f.side}`, `${f.qty} 股 @ ${f.price}`])),
      el('h3', {}, '每個停點的決定'),
      el('ul', {}, r.decisions.map(d => el('li', {}, `${d.date}：${d.decision || '沒有決定'}${d.reason ? `（${d.reason}）` : ''}`))),
    ], [
      el('h3', {}, '賺賠（兩邊都不扣成本）'),
      rows([['你的結果', mineText(r.mine)], ['照規則做', ruleText(r.rule)],
        ...(r.mine.kind === 'r' && r.mine.trips > 1 ? [['你的進出次數', `${r.mine.trips} 次（各自算 1R 後相加）`]] : []),
        ...(r.rule.triggered ? [['規則進場', `${r.rule.entry_date} @ ${num(r.rule.entry)}`], ['規則出場', `${r.rule.exit_date} @ ${num(r.rule.exit)}`],
          ['規則出場原因', EXITS[r.rule.reason] || r.rule.reason]] : [])]),
      r.days < 60 ? el('div', { class: 'm' }, `天數不同：規則答案看到第 60 天，你看到第 ${r.days} 天。`) : null,
      el('div', { class: 'acts' },
        button(r.again ? '已標記想再練（按一下取消）' : '想再練', () => act('again', { attempt_id: r.attempt_id, again: !r.again }), { class: 'plain', disabled: off() }),
        more ? button(off() ? working() : '下一題', () => act('start', { mode: S.mode, fresh: false }), { class: 'go', disabled: off() }) : null,
        button(more ? '今天到這裡' : '看今天摘要', () => act('show', { screen: 'summary' }), { class: more ? 'plain' : 'go', disabled: off() })),
    ]);
  }

  function summaryScreen() {
    return columns([
      el('h2', {}, '今天做完了'),
      el('div', { class: 'm' }, `${S.summary.length} 題`),
      button('回首頁', () => act('show', { screen: 'start' }), { class: 'go', disabled: off() }),
    ], S.summary.map(r => el('div', { class: 'item' }, el('b', {}, `${r.id} · ${r.symbol}`), r.remembered ? el('span', { class: 'm' }, '（記得這段，不列入統計）') : null,
        rows([['你的結果', mineText(r.mine)], ['照規則做', ruleText(r.rule)]]))));
  }

  function render() {
    if (!S) return;
    const screen = { stop: stopScreen, result: resultScreen, summary: summaryScreen }[S.screen] || startScreen;
    const parts = [el('div', { class: 'cols' }, screen())];
    if (message) {
      parts.unshift(el('div', { class: 'note error' }, message.text,
        message.incomplete ? button('只存到上一個停點（標記為不完整）', () => act('finish', { ...message.incomplete, incomplete: true }), { class: 'plain', disabled: off() }) : null));
    }
    app.replaceChildren(...parts);
    // A new screen or stop starts at the top, whatever was scrolled to before.
    const page = `${S.screen} ${S.active?.attempt_id} ${S.active?.stop_number}`;
    if (page !== shownPage) { shownPage = page; app.scrollTop = 0; }
  }

  load();
  return {
    update(view) { S = view; render(); },
    progress(date) { progress = date; render(); },
  };
}
