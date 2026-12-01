/**
 * Client half of dsh-token-lock.
 *
 * The composer dock gets a small lock chip at its far left. It calls the Host
 * `/reserve` command (registered by lib/index.js) to read and toggle the chat
 * reserve, so the button and the agent tool share one source of truth.
 */
window.__ModuleLoader__.load({
  id: 'dsh-token-lock',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    const STYLE_ID = 'dsh-token-lock-style';
    const CSS = [
      '.dsh-lock-chip{order:-1;flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;',
      'height:22px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;',
      'color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:11px;line-height:1;white-space:nowrap;',
      'transition:color .12s ease,border-color .12s ease,background .12s ease;}',
      '.dsh-lock-chip:hover{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);}',
      '.dsh-lock-chip:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dsh-lock-chip[data-state="on"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
      '.dsh-lock-chip[data-busy="true"]{opacity:.55;cursor:default;}',
    ].join('');

    // Module-level cache: one /reserve status per app load is enough, and it
    // keeps command events out of every session switch.
    let cached = null;

    function parseState(text) {
      const match = /^(on|off)\|([0-9]+(?:\.[0-9]+)?)$/.exec(String(text || '').trim());
      if (match === null) return undefined;
      return { on: match[1] === 'on', reserve: Number(match[2]) };
    }

    function runCommand(ctx, sessionId, line) {
      return ctx.remote.commands.execute(sessionId, line, []).then((result) => {
        if (!result.ok) throw new Error(result.error?.message || result.error?.code || 'command failed');
        if (result.value === undefined) throw new Error('unknown command');
        const commandResult = result.value.result;
        if (commandResult === undefined || commandResult.kind === 'error') {
          throw new Error(commandResult?.text || 'command error');
        }
        return commandResult.text || '';
      });
    }

    function lockIcon(locked) {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('rect', { x: 5, y: 10.5, width: 14, height: 10, rx: 2.4, strokeWidth: 1.9 }),
      locked
        ? h('path', { d: 'M8.2 10.5V7.8a3.8 3.8 0 0 1 7.6 0v2.7', strokeWidth: 1.9 })
        : h('path', { d: 'M8.2 10.5V7.8a3.8 3.8 0 0 1 7.3-1.2', strokeWidth: 1.9 }),
      h('circle', { cx: 12, cy: 15.5, r: 1.3, fill: 'currentColor', stroke: 'none' }));
    }

    function ReserveLock({ ctx, sessionId, t }) {
      const [state, setState] = useState(cached);
      const [missing, setMissing] = useState(false);
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        if (cached !== null || sessionId === undefined) return undefined;
        let alive = true;
        runCommand(ctx, sessionId, '/reserve status').then((text) => {
          const parsed = parseState(text);
          if (!alive || parsed === undefined) return;
          cached = parsed;
          setState(parsed);
        }).catch(() => {
          if (alive) setMissing(true);
        });
        return () => { alive = false; };
      }, [ctx, sessionId]);

      if (missing) return null;

      const on = state === null ? true : state.on;
      const reserve = state === null ? 0 : state.reserve;
      const label = on
        ? (t.on || '').replaceAll('{reserve}', String(reserve))
        : t.off;

      const toggle = async () => {
        if (busy || sessionId === undefined) return;
        setBusy(true);
        try {
          const parsed = parseState(await runCommand(ctx, sessionId, '/reserve toggle'));
          if (parsed !== undefined) {
            cached = parsed;
            setState(parsed);
          }
        } catch (error) {
          setMissing(true);
        } finally {
          setBusy(false);
        }
      };

      return h('button', {
        type: 'button',
        className: 'dsh-lock-chip',
        'data-state': on ? 'on' : 'off',
        'data-busy': busy ? 'true' : 'false',
        title: label,
        'aria-label': label,
        'aria-pressed': on ? 'false' : 'true',
        onClick: toggle,
      }, lockIcon(on), h('span', null, on ? ('预留 ¥' + reserve) : '预留关'));
    }

    return {
      inject: ['slots', 'remote', 'remote.commands', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          if (document.getElementById(STYLE_ID) !== null) return;
          const style = document.createElement('style');
          style.id = STYLE_ID;
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => { style.remove(); };
        });

        const labels = () => {
          let zh = true;
          try {
            zh = String((ctx.locale.getLocale() || {}).active || '').toLowerCase().indexOf('zh') === 0;
          } catch (error) {
            zh = true;
          }
          return zh
            ? {
                on: '聊天预留已开：余额低于 ¥{reserve} 时任务自动暂停（点击关闭）',
                off: '聊天预留已关：任务可以动用全部余额（点击开启）',
              }
            : {
                on: 'Chat reserve on: tasks pause below ¥{reserve} (click to turn off)',
                off: 'Chat reserve off: tasks may use the whole balance (click to turn on)',
              };
        };

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'token-lock',
          order: -1,
          inject: (sessionId) => ({ sessionId }),
        }, (props) => h(ReserveLock, { ctx, sessionId: props.sessionId, t: labels() })));
      },
    };
  },
});
