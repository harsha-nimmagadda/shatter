import { CAMPAIGN } from '../engine/campaign';
import {
  CODE_LENGTH,
  codeFromHash,
  hostCoop,
  joinCoop,
  NetError,
  normalizeCode,
  shareLink,
  type CoopMessage,
  type CoopPartner,
  type GuestLink,
  type HostLink,
} from '../net';
import { enter, leave } from './motion';
import type { Nav } from './nav';
import { thumbImg } from './thumb';
import { notice } from './toast';

export type CoopChoice =
  | { kind: 'campaign'; level: number }
  | { kind: 'endless'; seed: number };

export interface CoopStart {
  role: 'host' | 'guest';
  link: HostLink | GuestLink;
  choice: CoopChoice;
}

export interface CoopLobbyOpts {
  /** Number of campaign levels unlocked locally (1..15). */
  unlockedLevels: number;
  playerName: string;
  onStart(start: CoopStart): void;
  onBot(): void;
  onBack(): void;
  /** Optional network overrides (for tests). */
  net?: {
    hostCoop(name: string): Promise<HostLink>;
    joinCoop(code: string, name: string): Promise<GuestLink>;
  };
  /** Optional location override (for tests). */
  location?: { origin: string; pathname: string; search: string; hash: string };
}

export interface CoopLobbyHandle {
  close(instant?: boolean): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function parseChoice(raw: unknown): CoopChoice | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'campaign') {
    if (!Number.isInteger(r.level) || (r.level as number) < 1 || (r.level as number) > CAMPAIGN.length) return null;
    return { kind: 'campaign', level: r.level as number };
  }
  if (r.kind === 'endless') {
    if (typeof r.seed !== 'number' || !Number.isFinite(r.seed)) return null;
    return { kind: 'endless', seed: r.seed >>> 0 };
  }
  return null;
}

function extractCodeInput(raw: string): string {
  const fromUrl = codeFromHash(raw);
  if (fromUrl) return fromUrl;
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, CODE_LENGTH);
}

function statusLabel(status: CoopPartner['status']): string {
  switch (status) {
    case 'connected':
      return 'connected';
    case 'reconnecting':
      return 'reconnecting';
    case 'lost':
      return 'lost';
  }
}

function formatChoice(c: CoopChoice): string {
  if (c.kind === 'endless') return 'Endless waves';
  const name = CAMPAIGN[c.level - 1]?.name;
  return name ? `Level ${c.level} · ${name}` : `Level ${c.level}`;
}

/**
 * Opens the Co-op lobby flow inside `root` (CO-OP home, Host, Join, and Partner Waiting screens).
 * Registers each screen with `nav` and animates transitions with `enter` / `leave`.
 */
export function openCoopLobby(root: HTMLElement, nav: Nav, opts: CoopLobbyOpts): CoopLobbyHandle {
  const netApi = opts.net ?? { hostCoop, joinCoop };
  const unlockedCount = Math.max(1, Math.min(CAMPAIGN.length, Math.floor(opts.unlockedLevels || 1)));

  let cur: HTMLElement | null = null;
  let activeLink: HostLink | GuestLink | null = null;
  let pollTimer = 0;
  let disposed = false;
  let screenSeq = 0;

  const getLoc = (): { origin: string; pathname: string; search: string; hash: string } => {
    if (opts.location) return opts.location;
    if (typeof window !== 'undefined' && window.location) return window.location;
    return { origin: '', pathname: '/', search: '', hash: '' };
  };

  const stopPolling = (): void => {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = 0;
    }
  };

  const releaseLink = (closeIt: boolean): void => {
    stopPolling();
    if (!activeLink) return;
    const link = activeLink;
    activeLink = null;
    link.onPartner = null;
    link.onMessage = null;
    if (closeIt) link.close();
  };

  const dismissOverlay = (instant = false): void => {
    stopPolling();
    if (!cur) return;
    const ov = cur;
    cur = null;
    void leave(ov, instant);
  };

  const mount = (panel: HTMLElement, back: () => void, cls = ''): HTMLElement => {
    dismissOverlay();
    const ov = el('div', `ui-overlay coop-overlay${cls ? ` ${cls}` : ''}`);
    ov.append(panel);
    nav.register(ov, back);
    cur = ov;
    root.appendChild(ov);
    void enter(ov);
    nav.focusInitial(ov);
    return ov;
  };

  const launchMatch = (role: 'host' | 'guest', link: HostLink | GuestLink, choice: CoopChoice): void => {
    if (disposed) return;
    disposed = true;
    screenSeq++;
    // Hand ownership of `link` over to the game without closing it.
    releaseLink(false);
    dismissOverlay(false);
    opts.onStart({ role, link, choice });
  };

  const leaveToHome = (): void => {
    if (disposed) return;
    releaseLink(true);
    showHome();
  };

  const createPartnerBox = (): {
    box: HTMLElement;
    setWaiting(): void;
    setPartner(partner: CoopPartner, rtt: number | undefined): void;
  } => {
    const box = el('div', 'coop-partner-box');
    const row = el('div', 'coop-partner-row');
    const nameEl = el('b', 'coop-partner-name');
    const pingEl = el('span', 'coop-ping');
    row.append(nameEl, pingEl);

    const statusWrap = el('div', 'coop-status-row');
    const dot = el('span', 'coop-pulse');
    dot.setAttribute('aria-hidden', 'true');
    const statusEl = el('span', 'coop-status-text');
    statusWrap.append(dot, statusEl);

    box.append(row, statusWrap);

    return {
      box,
      setWaiting() {
        box.dataset.state = 'waiting';
        row.hidden = true;
        statusEl.textContent = 'Waiting for partner…';
        statusEl.dataset.status = 'waiting';
      },
      setPartner(partner: CoopPartner, rtt: number | undefined) {
        box.dataset.state = partner.status;
        row.hidden = false;
        nameEl.textContent = partner.name;
        pingEl.textContent = rtt !== undefined ? `${rtt} ms` : '— ms';
        statusEl.textContent = statusLabel(partner.status);
        statusEl.dataset.status = partner.status;
      },
    };
  };

  // ---- Screen 1: CO-OP home ----
  function showHome(): void {
    if (disposed) return;
    const token = ++screenSeq;
    releaseLink(true);

    const panel = el('div', 'ui-panel coop-panel coop-home');
    panel.append(el('div', 'ui-kicker', '2-PLAYER'), el('h2', 'coop-title', 'CO-OP'));

    const hostBtn = el('button', 'ui-btn mid primary', 'HOST GAME');
    hostBtn.dataset.primary = '1';
    const joinBtn = el('button', 'ui-btn mid', 'JOIN GAME');
    const botBtn = el('button', 'ui-btn mid', 'PLAY WITH BOT PARTNER');
    const backBtn = el('button', 'ui-btn small coop-back', 'BACK');
    backBtn.dataset.sfx = 'back';

    const onBack = (): void => {
      if (disposed || token !== screenSeq) return;
      disposed = true;
      screenSeq++;
      releaseLink(true);
      dismissOverlay(false);
      opts.onBack();
    };

    hostBtn.addEventListener('click', () => void startHosting());
    joinBtn.addEventListener('click', () => showJoin());
    botBtn.addEventListener('click', () => {
      if (disposed || token !== screenSeq) return;
      disposed = true;
      screenSeq++;
      releaseLink(true);
      dismissOverlay(false);
      opts.onBot();
    });
    backBtn.addEventListener('click', onBack);

    const btns = el('div', 'coop-menu-btns');
    btns.append(hostBtn, joinBtn, botBtn, backBtn);
    panel.append(btns);
    mount(panel, onBack);
  }

  // ---- Screen 2: Host ----
  async function startHosting(): Promise<void> {
    if (disposed) return;
    const token = ++screenSeq;
    releaseLink(true);

    const waitPanel = el('div', 'ui-panel coop-panel coop-hosting');
    waitPanel.append(el('div', 'ui-kicker', 'CO-OP'), el('h2', 'coop-title', 'HOST GAME'));
    const statusLine = el('div', 'coop-status-row');
    const pulse = el('span', 'coop-pulse');
    pulse.setAttribute('aria-hidden', 'true');
    const msg = el('span', 'coop-status-text', 'Opening room…');
    statusLine.append(pulse, msg);
    const errEl = el('div', 'ui-msg coop-err');
    const cancelBtn = el('button', 'ui-btn mid', 'CANCEL');
    cancelBtn.dataset.sfx = 'back';
    cancelBtn.dataset.primary = '1';
    const cancel = (): void => {
      if (disposed || token !== screenSeq) return;
      showHome();
    };
    cancelBtn.addEventListener('click', cancel);
    waitPanel.append(statusLine, errEl, cancelBtn);
    mount(waitPanel, cancel);

    try {
      const link = await netApi.hostCoop(opts.playerName);
      if (disposed || token !== screenSeq) {
        link.close();
        return;
      }
      showHostRoom(link);
    } catch (e) {
      if (disposed || token !== screenSeq) return;
      pulse.hidden = true;
      msg.textContent = 'Could not open room';
      errEl.textContent = e instanceof NetError || e instanceof Error ? e.message : 'Connection failed.';
      cancelBtn.textContent = 'BACK';
    }
  }

  function showHostRoom(link: HostLink): void {
    if (disposed) return;
    screenSeq++;
    activeLink = link;

    const panel = el('div', 'ui-panel coop-panel coop-host');
    panel.append(el('div', 'ui-kicker', 'ROOM CODE'));

    const codeWrap = el('div', 'coop-code-row');
    const codeEl = el('div', 'coop-code', link.code);
    codeEl.setAttribute('aria-label', `Room code ${link.code.split('').join(' ')}`);
    const copyBtn = el('button', 'ui-btn small coop-copy', 'COPY LINK');
    codeWrap.append(codeEl, copyBtn);
    panel.append(codeWrap);

    const linkUrl = shareLink(link.code, getLoc());
    copyBtn.addEventListener('click', () => {
      void (async () => {
        if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
          try {
            await navigator.share({
              title: 'Shatter Co-op',
              text: `Join my Shatter co-op room (${link.code})`,
              url: linkUrl,
            });
            return;
          } catch (e) {
            if ((e as { name?: string } | null)?.name === 'AbortError') return;
          }
        }
        try {
          await navigator.clipboard.writeText(linkUrl);
          copyBtn.textContent = 'COPIED!';
          notice(root, 'Invite link copied');
          window.setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = 'COPY LINK';
          }, 1800);
        } catch {
          window.prompt('Copy this invite link:', linkUrl);
        }
      })();
    });

    const partnerBox = createPartnerBox();
    partnerBox.setWaiting();
    panel.append(partnerBox.box);

    // Mode & level selection
    let mode: 'campaign' | 'endless' = 'campaign';
    let selectedLevel = 1;

    const picker = el('div', 'coop-picker');
    const modeLabel = el('div', 'coop-label', 'PLAY');
    const seg = el('div', 'ui-seg coop-seg');
    const campBtn = el('button', 'ui-btn small on', 'CAMPAIGN');
    const endBtn = el('button', 'ui-btn small', 'ENDLESS');
    seg.append(campBtn, endBtn);

    const lvSection = el('div', 'coop-levels');
    const lvInfo = el('div', 'coop-lvinfo');
    const lvGrid = el('div', 'coop-lvgrid');
    const lvBtns: HTMLButtonElement[] = [];

    const endlessInfo = el('div', 'coop-endless-info', 'Endless procedural waves · shared lives & score');
    endlessInfo.hidden = true;

    const currentChoice = (): CoopChoice =>
      mode === 'campaign'
        ? { kind: 'campaign', level: selectedLevel }
        : { kind: 'endless', seed: (Date.now() ^ (Math.random() * 2 ** 32)) >>> 0 };

    const syncSelection = (): void => {
      campBtn.classList.toggle('on', mode === 'campaign');
      endBtn.classList.toggle('on', mode === 'endless');
      lvSection.hidden = mode !== 'campaign';
      endlessInfo.hidden = mode !== 'endless';
      lvBtns.forEach((b, idx) => b.classList.toggle('on', idx + 1 === selectedLevel));
      const lv = CAMPAIGN[selectedLevel - 1];
      lvInfo.replaceChildren(
        thumbImg(selectedLevel - 1, 'coop-thumb'),
        el('span', undefined, lv ? `Level ${selectedLevel} · ${lv.name}` : `Level ${selectedLevel}`),
      );
      if (link.partner?.status === 'connected') {
        link.send({ t: 'choice', choice: mode === 'campaign' ? { kind: 'campaign', level: selectedLevel } : { kind: 'endless', seed: 0 } });
      }
    };

    for (let lv = 1; lv <= unlockedCount; lv++) {
      const b = el('button', 'ui-btn small coop-lvbtn', String(lv));
      b.setAttribute('aria-label', `Level ${lv}${CAMPAIGN[lv - 1] ? ` ${CAMPAIGN[lv - 1].name}` : ''}`);
      b.addEventListener('click', () => {
        selectedLevel = lv;
        syncSelection();
      });
      lvBtns.push(b);
      lvGrid.append(b);
    }
    lvSection.append(lvInfo, lvGrid);

    campBtn.addEventListener('click', () => {
      mode = 'campaign';
      syncSelection();
    });
    endBtn.addEventListener('click', () => {
      mode = 'endless';
      syncSelection();
    });

    picker.append(modeLabel, seg, lvSection, endlessInfo);
    panel.append(picker);
    syncSelection();

    const actions = el('div', 'coop-actions');
    const startBtn = el('button', 'ui-btn mid primary', 'START');
    startBtn.dataset.primary = '1';
    startBtn.disabled = true;
    const leaveBtn = el('button', 'ui-btn small', 'LEAVE');
    leaveBtn.dataset.sfx = 'back';
    actions.append(startBtn, leaveBtn);
    panel.append(actions);

    const refreshPartner = (): void => {
      const p = link.partner;
      if (!p) {
        partnerBox.setWaiting();
        startBtn.disabled = true;
      } else {
        partnerBox.setPartner(p, link.rtt);
        startBtn.disabled = p.status !== 'connected';
      }
    };

    link.onPartner = (p) => {
      refreshPartner();
      if (p?.status === 'connected') {
        link.send({ t: 'choice', choice: mode === 'campaign' ? { kind: 'campaign', level: selectedLevel } : { kind: 'endless', seed: 0 } });
      }
    };

    startBtn.addEventListener('click', () => {
      if (link.partner?.status !== 'connected') return;
      const choice = currentChoice();
      link.send({ t: 'start', choice });
      launchMatch('host', link, choice);
    });
    leaveBtn.addEventListener('click', leaveToHome);

    mount(panel, leaveToHome);
    refreshPartner();
    pollTimer = window.setInterval(refreshPartner, 500);
  }

  // ---- Screen 3: Join ----
  function showJoin(prefill = '', initialError = ''): void {
    if (disposed) return;
    const token = ++screenSeq;
    releaseLink(true);

    const panel = el('div', 'ui-panel coop-panel coop-join');
    panel.append(el('div', 'ui-kicker', 'CO-OP'), el('h2', 'coop-title', 'JOIN GAME'));

    const field = el('label', 'coop-field');
    field.append(el('span', 'coop-label', 'ROOM CODE'));
    const input = el('input', 'coop-input');
    input.type = 'text';
    input.placeholder = 'ABC234';
    input.autocomplete = 'off';
    input.autocapitalize = 'characters';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Room code');
    input.value = extractCodeInput(prefill);
    field.append(input);
    panel.append(field);

    const errEl = el('div', 'ui-msg coop-err', initialError);
    errEl.setAttribute('role', 'alert');
    panel.append(errEl);

    const actions = el('div', 'coop-actions');
    const joinBtn = el('button', 'ui-btn mid primary', 'JOIN');
    joinBtn.dataset.primary = '1';
    const backBtn = el('button', 'ui-btn small', 'BACK');
    backBtn.dataset.sfx = 'back';
    actions.append(joinBtn, backBtn);
    panel.append(actions);

    let joining = false;
    const setBusy = (busy: boolean): void => {
      joining = busy;
      input.disabled = busy;
      joinBtn.disabled = busy;
      joinBtn.textContent = busy ? 'JOINING…' : 'JOIN';
    };

    const submitJoin = async (): Promise<void> => {
      if (joining || disposed || token !== screenSeq) return;
      const code = normalizeCode(input.value);
      if (!code) {
        errEl.textContent = 'Enter a valid 6-character room code.';
        input.focus();
        return;
      }
      errEl.textContent = '';
      setBusy(true);
      try {
        const link = await netApi.joinCoop(code, opts.playerName);
        if (disposed || token !== screenSeq) {
          link.close();
          return;
        }
        showGuestRoom(link);
      } catch (e) {
        if (disposed || token !== screenSeq) return;
        setBusy(false);
        errEl.textContent = e instanceof NetError || e instanceof Error ? e.message : 'Could not join room.';
        input.focus();
      }
    };

    input.addEventListener('input', () => {
      const cleaned = extractCodeInput(input.value);
      if (input.value !== cleaned) input.value = cleaned;
      errEl.textContent = '';
    });
    input.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (!text) return;
      e.preventDefault();
      input.value = extractCodeInput(text);
      errEl.textContent = '';
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === ' ') {
        e.stopPropagation();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void submitJoin();
      }
    });

    joinBtn.addEventListener('click', () => void submitJoin());
    backBtn.addEventListener('click', () => {
      if (!disposed && token === screenSeq) showHome();
    });

    mount(panel, () => {
      if (!disposed && token === screenSeq) showHome();
    });
    // Focus the input right away so typing works immediately unless an error occurred.
    if (!prefill) input.focus({ preventScroll: true });
  }

  function autoJoinFromHash(code: string): void {
    if (disposed) return;
    const token = ++screenSeq;
    releaseLink(true);

    const panel = el('div', 'ui-panel coop-panel coop-joining');
    panel.append(el('div', 'ui-kicker', 'CO-OP'), el('h2', 'coop-title', `JOINING ${code}`));
    const statusLine = el('div', 'coop-status-row');
    const pulse = el('span', 'coop-pulse');
    pulse.setAttribute('aria-hidden', 'true');
    statusLine.append(pulse, el('span', 'coop-status-text', 'Connecting to host…'));
    const cancelBtn = el('button', 'ui-btn small', 'CANCEL');
    cancelBtn.dataset.sfx = 'back';
    cancelBtn.dataset.primary = '1';
    const cancel = (): void => {
      if (disposed || token !== screenSeq) return;
      showJoin(code);
    };
    cancelBtn.addEventListener('click', cancel);
    panel.append(statusLine, cancelBtn);
    mount(panel, cancel);

    void netApi
      .joinCoop(code, opts.playerName)
      .then((link) => {
        if (disposed || token !== screenSeq) {
          link.close();
          return;
        }
        showGuestRoom(link);
      })
      .catch((e) => {
        if (disposed || token !== screenSeq) return;
        const msg = e instanceof NetError || e instanceof Error ? e.message : 'Could not join room.';
        showJoin(code, msg);
      });
  }

  // ---- Screen 4: Guest connected room ----
  function showGuestRoom(link: GuestLink): void {
    if (disposed) return;
    screenSeq++;
    activeLink = link;

    const panel = el('div', 'ui-panel coop-panel coop-guest');
    panel.append(el('div', 'ui-kicker', `ROOM ${link.code}`), el('h2', 'coop-title', 'CO-OP LOBBY'));

    const partnerBox = createPartnerBox();
    panel.append(partnerBox.box);

    const modeBox = el('div', 'coop-guest-mode');
    const modeLabel = el('div', 'coop-label', 'GAME');
    const modeVal = el('div', 'coop-guest-choice', 'Waiting for host to start…');
    modeBox.append(modeLabel, modeVal);
    panel.append(modeBox);

    const leaveBtn = el('button', 'ui-btn mid', 'LEAVE');
    leaveBtn.dataset.sfx = 'back';
    leaveBtn.dataset.primary = '1';
    leaveBtn.addEventListener('click', leaveToHome);
    panel.append(leaveBtn);

    const refreshPartner = (): void => {
      const p = link.partner;
      if (p) partnerBox.setPartner(p, link.rtt);
    };

    link.onPartner = () => refreshPartner();
    link.onMessage = (msg: CoopMessage) => {
      if (msg.t === 'choice') {
        const c = parseChoice(msg.choice);
        if (c) modeVal.textContent = formatChoice(c);
        return;
      }
      if (msg.t === 'start') {
        const choice = parseChoice(msg.choice);
        if (!choice) return;
        launchMatch('guest', link, choice);
      }
    };

    mount(panel, leaveToHome);
    refreshPartner();
    pollTimer = window.setInterval(refreshPartner, 500);
  }

  // Auto-join immediately when opened with #join=CODE
  const loc = getLoc();
  const hashCode = codeFromHash(loc.hash);
  if (hashCode) {
    if (typeof history !== 'undefined' && !opts.location) {
      try {
        history.replaceState(null, '', loc.pathname + loc.search);
      } catch {
        /* ignore in restricted contexts */
      }
    }
    autoJoinFromHash(hashCode);
  } else {
    showHome();
  }

  return {
    close(instant = false) {
      if (disposed) return;
      disposed = true;
      screenSeq++;
      releaseLink(true);
      dismissOverlay(instant);
    },
  };
}
