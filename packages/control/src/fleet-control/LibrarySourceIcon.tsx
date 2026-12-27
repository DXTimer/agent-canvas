/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderLibrarySourceIcon(c: any) {
  return (
    <>
      {c.isGithub && (
        <svg width="10" height="10" viewBox="0 0 16 16" fill="#7a7a83">
          <path d="M8 0C3.6 0 0 3.6 0 8c0 3.5 2.3 6.5 5.5 7.6.4.1.5-.2.5-.4v-1.4c-2.2.5-2.7-1-2.7-1-.4-.9-.9-1.2-.9-1.2-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.2 1.9.9 2.3.7.1-.5.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-3.9 0-.9.3-1.6.8-2.1 0-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.6 7.6 0 014 0c1.5-1 2.2-.8 2.2-.8.5 1.1.1 1.9.1 2.1.5.5.8 1.2.8 2.1 0 3-1.8 3.7-3.6 3.9.3.3.6.8.6 1.6v2.3c0 .2.1.5.5.4A8 8 0 0016 8c0-4.4-3.6-8-8-8z" />
        </svg>
      )}
      {c.isMarket && (
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none">
          <path
            d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"
            stroke="#7a7a83"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {c.isLocal && (
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none">
          <path
            d="M4 7h16M4 12h16M4 17h10"
            stroke="#7a7a83"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      )}
    </>
  );
}
