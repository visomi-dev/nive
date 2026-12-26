// Match the Nive canvas, card and primary action without loading an Angular application.
export const handoffStyles = `
  :root {
    color-scheme: light;
    --canvas: #edf2ef;
    --surface: #fff;
    --ink: #14201b;
    --border: #dce5df;
    --brand: #176448;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --canvas: #0c1311;
      --surface: #192220;
      --ink: #f1f6f3;
      --border: #24312c;
    }
    progress { --brand: #8ee6b1; }
  }
  body {
    display: grid;
    min-height: 100dvh;
    margin: 0;
    padding: 1rem;
    box-sizing: border-box;
    place-items: start center;
    background: var(--canvas);
    color: var(--ink);
    font-family: system-ui, sans-serif;
  }
  main {
    display: grid;
    gap: 1rem;
    box-sizing: border-box;
    width: min(100%, 28rem);
    margin-block-start: 4rem;
    padding: 1.5rem;
    border: 1px solid var(--border);
    border-radius: 1.5rem;
    background: var(--surface);
  }
  h1 { margin: 0; font-size: 1.5rem; line-height: 1.25; }
  progress {
    /* The failure link takes over this element's place after the heading. */
    order: -1;
    appearance: none;
    width: 2.25rem;
    height: 2.25rem;
    border: 0;
    background: var(--brand);
    mask: url('/static/brand/nive-loader-smil.svg') center / contain no-repeat;
    mask-mode: alpha;
  }
  progress::-webkit-progress-bar { background: transparent; }
  progress::-moz-progress-bar { background: transparent; }
  @media (prefers-reduced-motion: reduce) {
    progress { mask-image: url('/static/brand/nive-loader-still.svg'); }
  }
  a {
    display: grid;
    min-height: 2.75rem;
    padding-inline: 1rem;
    place-items: center;
    border-radius: 0.5rem;
    background: var(--brand);
    color: white;
    font-weight: 600;
    text-decoration: none;
  }
  a.continue {
    justify-self: start;
    background: transparent;
    color: var(--ink);
    font-weight: inherit;
    text-decoration: underline;
  }
  a:not(.continue):hover { background: #14523c; }
  a:focus-visible { outline: 2px solid currentColor; outline-offset: -4px; }
`;
