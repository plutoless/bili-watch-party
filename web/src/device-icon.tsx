const paths = {
  invite: 'M10 13a5 5 0 0 0 7.1 0l3-3a5 5 0 0 0-7.1-7.1L11.3 5M14 11a5 5 0 0 0-7.1 0l-3 3A5 5 0 0 0 11 21.1l2-2',
  leave: 'M10 4H5v16h5M10 12h11m-4-4 4 4-4 4',
  audio: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6',
  video: 'M4 5h10q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM16 10l6-4v12l-6-4',
  volume: 'M3 9h4l5-4v14l-5-4H3ZM16 8q4 4 0 8M19 5q7 7 0 14',
  chat: 'M20 14a4 4 0 0 1-4 4H9l-5 3v-4q-2-1-2-4V8a5 5 0 0 1 5-5h9a5 5 0 0 1 5 5v6ZM7 9h9M7 13h5',
  collapse: 'M4 4h16v16H4ZM15 4v16M7 9l3 3-3 3',
  send: 'M3 4l18 8-18 8 3-8ZM6 12h8',
};

export function DeviceIcon({ name, off }: { name: keyof typeof paths; off?: boolean }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />{off && <path d="M2 2l20 20" />}
  </svg>;
}
