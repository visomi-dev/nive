// The auth browser tests compare the canvas with the Angular startup shell in both themes.
export const handoffStyles = `
  @font-face {
    font-family: Manrope;
    src: url('/static/fonts/manrope-latin-600-normal.woff2') format('woff2');
    font-weight: 600;
    font-display: swap;
  }
  :root {
    color-scheme: light;
    --canvas-light: #edf2ef;
    --canvas-dark: #0c1311;
    --ink-light: #14201b;
    --ink-dark: #f1f6f3;
    --focus-light: #176448;
    --focus-dark: #73dba1;
    --canvas: var(--canvas-light);
    --ink: var(--ink-light);
    --focus: var(--focus-light);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-color-scheme='light']) {
      color-scheme: dark;
      --canvas: var(--canvas-dark);
      --ink: var(--ink-dark);
      --focus: var(--focus-dark);
    }
  }
  :root[data-color-scheme='dark'] {
    color-scheme: dark;
    --canvas: var(--canvas-dark);
    --ink: var(--ink-dark);
    --focus: var(--focus-dark);
  }
  body {
    margin: 0;
    min-height: 100dvh;
    background: var(--canvas);
    color: var(--ink);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .restart {
    display: grid;
    justify-items: start;
    gap: 1rem;
    box-sizing: border-box;
    width: 100%;
    max-width: 30rem;
    margin-inline: auto;
    padding: calc(max(0.75rem, env(safe-area-inset-top)) + 2.75rem + 1.5rem)
      max(1rem, env(safe-area-inset-right)) 1rem max(1rem, env(safe-area-inset-left));
    font-family: Manrope, ui-sans-serif, system-ui, sans-serif;
  }
  .restart h1 { margin: 0; font-size: 1.875rem; font-weight: 600; line-height: 1.25; }
  .restart h1[tabindex="-1"]:focus { outline: none; }
  a {
    display: grid;
    min-height: 2.75rem;
    padding-inline: 1rem;
    place-items: center;
    border-radius: 0.875rem;
    background: #176448;
    color: white;
    font-weight: 600;
    text-decoration: none;
  }
  a:hover { background: #14523c; }
  a:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
`;

export const handoffEntryButtonStyles = `
  html { scrollbar-gutter: stable; }
  .restart a {
    box-sizing: border-box;
    width: 100%;
    min-height: 3rem;
    border-radius: 0.5rem;
    font-weight: 500;
  }
`;
