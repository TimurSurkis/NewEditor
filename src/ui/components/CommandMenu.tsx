import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

export function CommandMenu({
  title,
  children,
  group = 'workspace-command-menu',
  label,
  anchorRef,
}: {
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly group?: string;
  readonly label?: string;
  readonly anchorRef?: React.Ref<HTMLElement>;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target))
        menu.current?.removeAttribute('open');
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  return (
    <details
      ref={menu}
      className="command-menu"
      name={group}
      onBlur={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          event.currentTarget.removeAttribute('open');
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.removeAttribute('open');
        event.currentTarget.querySelector('summary')?.focus();
      }}
      onClick={(event) => {
        const element = event.target;
        if (element instanceof Element && element.closest('button:not(:disabled)')) {
          if (event.currentTarget.contains(document.activeElement))
            event.currentTarget.querySelector('summary')?.focus();
          event.currentTarget.removeAttribute('open');
        }
      }}
    >
      <summary ref={anchorRef} aria-label={label} title={label}>
        {title}
      </summary>
      <div className="command-menu-items">{children}</div>
    </details>
  );
}
