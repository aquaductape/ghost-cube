// Shared UI Tailwind class presets ensuring 1:1 visual parity and consistency
// across all Ghost Cube menus, popovers, and dialogs.

export const BTN_BASE =
  'border border-line rounded-[8px] bg-surface text-ink cursor-pointer transition-[background-color,border-color,box-shadow,opacity,color] duration-150 hover:enabled:border-line-strong disabled:opacity-[0.38] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2';

export const BTN_PRESSED =
  'aria-[pressed=true]:bg-ink aria-[pressed=true]:border-ink aria-[pressed=true]:text-ink-inverse';

export const BTN_ICON = `${BTN_BASE} ${BTN_PRESSED} grid place-items-center w-[34px] h-[34px] p-0 flex-none`;

export const BTN_PILL = `${BTN_BASE} ${BTN_PRESSED} inline-flex items-center justify-center h-[34px] px-[11px] text-[0.84rem] font-[550] whitespace-nowrap flex-none`;

export const BTN_ROUND = `${BTN_BASE} grid place-items-center w-[36px] h-[36px] p-0 rounded-full font-semibold`;

export const BTN_COLOR_PICK =
  'color-pick inline-flex items-center gap-[7px] h-[34px] pl-[7px] pr-[10px] border border-line rounded-[8px] bg-surface text-ink text-[0.84rem] font-[550] whitespace-nowrap flex-none cursor-pointer transition-[border-color,box-shadow,opacity] duration-150 hover:enabled:border-line-strong aria-[expanded=true]:border-ink aria-[expanded=true]:shadow-[0_0_0_1px_var(--ink)] disabled:opacity-[0.38] disabled:pointer-events-none disabled:cursor-default focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2';

export const BTN_CHIP_PILL =
  'inline-flex items-center gap-[5px] h-[28px] pl-[8px] pr-[10px] border border-line rounded-full bg-surface text-ink text-[0.78rem] font-[550] flex-none whitespace-nowrap cursor-pointer transition-[background-color,border-color] duration-150 hover:enabled:border-line-strong disabled:opacity-[0.38] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2';

export const MENU_LABEL = 'text-[0.78rem] text-muted mr-[2px] max-sm:hidden';

export const ariaBool = (value: boolean): 'true' | 'false' => (value ? 'true' : 'false');
