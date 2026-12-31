import type { ComponentChildren, JSX } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { CHAINS, isTestnet } from '@radwallet/core';
import { ChainIcon } from './bits.js';

interface Choice<T extends string> {
  value: T;
  label: string;
  icon?: ComponentChildren;
  group?: string;
  detail?: string;
  meta?: string;
  metaLabel?: string;
}

export function networkChoices(ids: number[], includeAll = false): Choice<string>[] {
  const rows: Choice<string>[] = [];
  if (includeAll) rows.push({ value: 'all', label: 'all networks', icon: '◇' });
  for (const test of [false, true]) {
    for (const id of ids) {
      if (isTestnet(id) !== test) continue;
      rows.push({
        value: String(id), label: CHAINS[id].name, icon: <ChainIcon chainId={id} />,
        group: test ? 'testnet' : 'mainnet', meta: String(id), metaLabel: `chain ID ${id}`,
      });
    }
  }
  return rows;
}

interface PickerProps<T extends string> {
  label: string;
  title: string;
  value: T;
  choices: Choice<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}

export function ChoicePicker<T extends string>(props: PickerProps<T>) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const description = useId();
  const current = props.choices.find((row) => row.value === props.value);
  return (
    <>
      <button type="button" ref={trigger} class={`choicebtn ${props.className ?? 'netsel'}`}
        aria-label={props.label} aria-describedby={description} aria-haspopup="dialog"
        aria-expanded={open} value={props.value} disabled={props.disabled}
        onClick={() => setOpen(true)}>
        {current?.icon && <span class="choicemark" aria-hidden="true">{current.icon}</span>}
        <span id={description} class="choicevalue">{current?.label}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && <ChoiceDialog {...props} dismiss={() => {
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
      }} />}
    </>
  );
}

function ChoiceDialog<T extends string>({
  title, choices, value, onChange, disabled, dismiss,
}: PickerProps<T> & { dismiss: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const rows = term ? choices.filter((row) =>
    [row.label, row.detail, row.meta, row.group].some((s) => s?.toLowerCase().includes(term)),
  ) : choices;

  // The top layer also works inside SEND and the wallet drawer. Only the
  // innermost dialog should handle Escape and Tab.
  useLayoutEffect(() => {
    const dialog = box.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    return () => dialog.close();
  }, []);

  function close() {
    box.current?.close();
    dismiss();
  }

  function navigate(event: JSX.TargetedKeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    const { key, target, currentTarget } = event;
    if (key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (key === 'Tab') {
      const tabs = currentTarget.querySelectorAll<HTMLElement>('button:enabled, input');
      const first = tabs[0], last = tabs[tabs.length - 1];
      if (target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }
    if (target instanceof HTMLInputElement && key !== 'ArrowDown' && key !== 'ArrowUp') return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const buttons = [...currentTarget.querySelectorAll<HTMLButtonElement>('.choicerow')];
    const index = buttons.indexOf(target as HTMLButtonElement);
    const last = buttons.length - 1;
    const next = key === 'Home' ? 0 : key === 'End' ? last
      : key === 'ArrowDown' ? (index === last ? 0 : index + 1)
      : index <= 0 ? last : index - 1;
    buttons[next]?.focus();
  }

  return (
    <dialog ref={box} class="choicebox" aria-label={title} onKeyDown={navigate}
      onCancel={close} onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div class="drawerhead">
        <h2 class="simhead">{title}</h2>
        <button type="button" class="x" aria-label="close list" onClick={close}>[X]</button>
      </div>
      {(choices.length > 12 || query) && <div class="drawerfilters">
        <input class="field search" aria-label="search list" placeholder="Search"
          value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
      </div>}
      <div class="choicelist">
        {rows.map((row, i) => (
          <div key={row.value}>
            {row.group && row.group !== rows[i - 1]?.group &&
              <h3 class="choicegroup">{row.group}</h3>}
            <button type="button" class="choicerow" value={row.value}
              aria-pressed={row.value === value} disabled={disabled}
              onClick={() => {
                close();
                if (row.value !== value) onChange(row.value);
              }}>
              {row.icon && <span class="choicemark" aria-hidden="true">{row.icon}</span>}
              <span class="choiceinfo">
                <span class="choicelabel">{row.label}</span>
                {row.meta && <span class="choicemeta" aria-label={row.metaLabel}>{row.meta}</span>}
                {row.detail && <span class="choicedetail">{row.detail}</span>}
              </span>
              <span class="choicecheck" aria-hidden="true">{row.value === value && '✓'}</span>
            </button>
          </div>
        ))}
        {!rows.length && <div class="empty" role="status">No matches</div>}
      </div>
    </dialog>
  );
}
