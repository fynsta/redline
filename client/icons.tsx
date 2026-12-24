/** Line icons on a 16×16 grid, drawn in the text color. The button around one carries the label. */
const PATHS = {
  download: 'M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 12v1.5h11V12',
  history: 'M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5V5H5M8 5v3l2 1.5',
  changes: 'M5 2.5v5M2.5 5h5M8.5 11h5',
  settings: 'M2.5 4.5H4M7 4.5h6.5M2.5 11.5H9M12 11.5h1.5M7 4.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0M12 11.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0',
  pull: 'M8 6.5v7M5 10.5l3 3 3-3M9.5 3.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0',
  land: 'M8 13.5v-7M5 9.5l3-3 3 3M9.5 3.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0',
  review: 'M7 2.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 1 1 0-9M10.5 10.5l3 3',
  search: 'M7 2.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 1 1 0-9M10.5 10.5l3 3',
  commands: 'M3 4.5l3.5 3.5L3 11.5M8.5 11.5h4.5',
  accept: 'M3 8.5l3 3 7-7',
  reject: 'M4 4l8 8M12 4l-8 8',
  undo: 'M5.5 3.5 2.5 6.5l3 3M2.5 6.5h7a3.5 3.5 0 0 1 0 7H7',
  resolve: 'M2.5 8a5.5 5.5 0 1 0 11 0a5.5 5.5 0 1 0-11 0M5.5 8l2 2 3-3.5',
  retry: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5V5H11',
  delete: 'M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9',
  stop: 'M4.5 4.5h7v7h-7z',
}

export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg class="rl-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d={PATHS[name]} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}
