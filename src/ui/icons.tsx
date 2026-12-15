// Shared SVG icons for Ghost Cube controls, menus, and editors.

import type { VoidComponent } from 'solid-js';

interface IconProps {
  class?: string;
}

export const SchemeIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-4 h-4'} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5" />
    <path d="M8 1.75a6.25 6.25 0 0 1 0 12.5z" fill="currentColor" />
  </svg>
);

export const AlignLayersIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px] flex-none'} viewBox="0 0 20 20" aria-hidden="true">
    <g class="outer-layers" fill="currentColor">
      <rect x="3" y="2.7" width="4.6" height="3.6" rx="1" />
      <rect x="9.4" y="2.7" width="7.6" height="3.6" rx="1" />
      <rect x="3" y="13.7" width="4.6" height="3.6" rx="1" />
      <rect x="9.4" y="13.7" width="7.6" height="3.6" rx="1" />
    </g>
    <g class="mid-layer" fill="currentColor">
      <rect x="3" y="8.2" width="7.4" height="3.6" rx="1" />
      <rect x="12.2" y="8.2" width="4.8" height="3.6" rx="1" />
    </g>
  </svg>
);

export const ShuffleIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px] flex-none'} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 17.5h4.2L15.8 6.5h4.7" />
    <path d="M17.5 3.5l3.5 3-3.5 3" />
    <path d="M3 6.5h4.2L9.5 9.5" />
    <path d="M13.5 14.5L15.8 17.5h4.7" />
    <path d="M17.5 14.5l3.5 3-3.5 3" />
  </svg>
);

export const UndoIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M7.2 4.5L3.8 7.8l3.4 3.3" />
    <path d="M4.2 7.8H12a4 4 0 0 1 0 8H8.8" />
  </svg>
);

export const ResetIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3.5 10a6.5 6.5 0 1 0 1.9-4.6L3.5 7.3" />
    <path d="M3.5 3.8v3.5H7" />
  </svg>
);

export const RealignIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M10 3.2V16.8" />
    <path d="M3.2 10H16.8" />
    <path d="M6.2 13.8L13.8 6.2" />
  </svg>
);

const DOUBLE_WRENCH_PATH =
  'M8.3 10.2H15.7C16.4 8.2 18.2 7.5 20.1 8L22.4 9.3V10.5H19.1L18.2 12L19.1 13.5H22.4V14.7L20.1 16C18.2 16.5 16.4 15.8 15.7 13.8H8.3C7.6 15.8 5.8 16.5 3.9 16L1.6 14.7V13.5H4.9L5.8 12L4.9 10.5H1.6V9.3L3.9 8C5.8 7.5 7.6 8.2 8.3 10.2Z';

export const RepairIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px] flex-none'} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d={DOUBLE_WRENCH_PATH} transform="rotate(45 12 12)" />
    <path d={DOUBLE_WRENCH_PATH} transform="rotate(-45 12 12)" />
  </svg>
);

export const CentersIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[17px] h-[17px]'} viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
    <rect class="opacity-[0.24]" x="1.5" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="6.9" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="12.3" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="1.5" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="6.9" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="12.3" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="1.5" y="12.3" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="6.9" y="12.3" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="12.3" y="12.3" width="4.2" height="4.2" rx="1" />
  </svg>
);

export const EdgesIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[17px] h-[17px]'} viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
    <rect class="opacity-[0.24]" x="1.5" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="6.9" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="12.3" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="1.5" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="6.9" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="12.3" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="1.5" y="12.3" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="6.9" y="12.3" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="12.3" y="12.3" width="4.2" height="4.2" rx="1" />
  </svg>
);

export const CornersIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[17px] h-[17px]'} viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
    <rect class="opacity-[0.96]" x="1.5" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="6.9" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="12.3" y="1.5" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="1.5" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="6.9" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="12.3" y="6.9" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="1.5" y="12.3" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.24]" x="6.9" y="12.3" width="4.2" height="4.2" rx="1" />
    <rect class="opacity-[0.96]" x="12.3" y="12.3" width="4.2" height="4.2" rx="1" />
  </svg>
);

export const PlusIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[13px] h-[13px]'} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
    <path d="M8 3.2v9.6M3.2 8h9.6" />
  </svg>
);

export const PinIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[13px] h-[13px]'} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9.8 2.4l3.8 3.8-1.4 1.4-1.2-.3-2.5 2.5.4 1.9-1.1 1.1-2.3-2.3-3 3-.6-.6 3-3-2.3-2.3 1.1-1.1 1.9.4 2.5-2.5-.3-1.2z" />
  </svg>
);

export const ChevronLeftIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12.5 5L7.5 10l5 5" />
  </svg>
);

export const ChevronRightIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[11px] h-[11px]'} viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4.5 2.5L8 6l-3.5 3.5" />
  </svg>
);

export const ChevronDownIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[11px] h-[11px]'} viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 4.5l3 3 3-3" />
  </svg>
);

export const ShareIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M10 12.5V3.5" />
    <path d="M6.8 6.7L10 3.5l3.2 3.2" />
    <path d="M4.5 11.5v3.2a1.8 1.8 0 0 0 1.8 1.8h7.4a1.8 1.8 0 0 0 1.8-1.8v-3.2" />
  </svg>
);

export const CheckIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4.5 10.5l3.6 3.6 7.4-7.8" />
  </svg>
);

export const CloseIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[13px] h-[13px]'} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </svg>
);

export const CloseLargeIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[18px] h-[18px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true">
    <path d="M5 5l10 10M15 5L5 15" />
  </svg>
);

export const SettingsIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[16px] h-[16px]'} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.32-1.915Z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

export const MoreVertIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[13px] h-[13px]'} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <circle cx="8" cy="3.2" r="1.35" />
    <circle cx="8" cy="8" r="1.35" />
    <circle cx="8" cy="12.8" r="1.35" />
  </svg>
);

export const TrashIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[14px] h-[14px]'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3.5 5.5h13" />
    <path d="M7.5 5.5V4a1.2 1.2 0 0 1 1.2-1.2h2.6A1.2 1.2 0 0 1 12.5 4v1.5" />
    <path d="M5.2 5.5l.8 10.1a1.6 1.6 0 0 0 1.6 1.5h4.8a1.6 1.6 0 0 0 1.6-1.5l.8-10.1" />
    <path d="M8.3 9v4.8M11.7 9v4.8" />
  </svg>
);

export const ScreenShareIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[14px] h-[14px] flex-none'} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="2.5" y="3.5" width="15" height="10.5" rx="2" />
    <path d="M7 17h6M10 14v3" />
    <path d="M10 11.2V6.8M7.8 8.8L10 6.6l2.2 2.2" />
  </svg>
);

export const ExternalLinkIcon: VoidComponent<IconProps> = (props) => (
  <svg class={props.class ?? 'w-[12px] h-[12px] flex-none'} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9.5 2.5h4v4" />
    <path d="M13.5 2.5L7.5 8.5" />
    <path d="M12 9.2v3a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 3.8 4h3" />
  </svg>
);
