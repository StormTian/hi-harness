function Calendar() {
  return (
    <g transform="rotate(9 50 50)">
      <rect x="19" y="22" width="64" height="63" rx="12" fill="#426ac4" />
      <rect x="19" y="19" width="64" height="62" rx="11" fill="#d8e6ff" stroke="#81a7eb" />
      <rect x="19" y="16" width="64" height="61" rx="10" fill="white" stroke="#91b6f3" />
      <path d="M19 35V26a10 10 0 0 1 10-10h44a10 10 0 0 1 10 10v9Z" fill="#4984f3" />
      {[34, 68].map((x) => (
        <g key={x}>
          <circle cx={x} cy="25" r="4" fill="#2757ba" />
          <path d={'M' + x + ' 24V12'} stroke="#285abc" strokeWidth="6" />
          <path d={'M' + x + ' 24V12'} stroke="#d5e5ff" strokeWidth="3.6" />
        </g>
      ))}
      {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
        <rect
          key={i}
          x={28 + (i % 4) * 13}
          y={43 + Math.floor(i / 4) * 14}
          width="7"
          height="7"
          rx="2"
          fill={i === 1 ? '#6099fb' : '#d4e1f5'}
        />
      ))}
      <circle cx="76" cy="70" r="18" fill="#e5f0ff" />
      <circle cx="76" cy="70" r="15.5" fill="#4788f9" />
      <path d="M76 60v10l6 3" stroke="white" strokeWidth="3.4" fill="none" />
    </g>
  );
}
function Project() {
  return (
    <g transform="rotate(-8 50 50)">
      <path d="M12 72V29q0-8 8-8h18l10 9h31q7 0 7 8v35q0 8-8 8H20q-8 0-8-9" fill="#248a72" />
      <g transform="rotate(15 54 48)">
        <rect
          x="33"
          y="11"
          width="47"
          height="57"
          rx="6"
          fill="#faffff"
          stroke="#9ddccc"
          strokeWidth="1.5"
        />
        <path d="M41 21h19m-19 7h29m-29 7h24" stroke="#9edccd" strokeWidth="3" />
      </g>
      <path d="M13 74l4-28q1-6 8-6h60q7 0 6 7l-5 28q-1 7-9 7H21q-10 0-8-8" fill="#55c4a2" />
      <path d="M17 47q1-6 8-6h59q6 0 6 5" fill="none" stroke="#79dbb9" strokeWidth="2" />
      <path d="M24 73h16" stroke="#bcf2dc" strokeWidth="3" />
      <circle cx="75" cy="74" r="17" fill="white" stroke="#afe4d6" />
      <path d="m67 74 5 5 10-11" stroke="#2eab89" strokeWidth="4" fill="none" />
    </g>
  );
}
function Report() {
  return (
    <g transform="rotate(10 48 48)">
      <rect x="22" y="14" width="55" height="73" rx="9" fill="#8568d7" stroke="#7050c6" />
      <rect x="18" y="11" width="55" height="73" rx="8" fill="#d6cafb" stroke="#b3a0e9" />
      <rect x="16" y="9" width="55" height="71" rx="8" fill="#fff" stroke="#baa8eb" />
      <path d="M26 21h18" stroke="#9174ed" strokeWidth="4" />
      <path d="M26 30h33m-33 6h25" stroke="#ded6f8" strokeWidth="3" />
      <rect x="26" y="55" width="7" height="13" rx="2" fill="#cab9ff" />
      <rect x="37" y="49" width="7" height="19" rx="2" fill="#af95ff" />
      <rect x="48" y="43" width="7" height="25" rx="2" fill="#9174ed" />
      <g transform="rotate(28 75 59)">
        <path d="M69 29h12v50l-6 9-6-9Z" fill="#ffcb69" />
        <path d="M76 33h5v46h-5Z" fill="#ffae53" />
        <path d="M69 35v-7q0-3 3-3h6q3 0 3 3v7Z" fill="#ff937f" />
        <path d="M69 35h12" stroke="#fff2cf" strokeWidth="3" />
        <path d="M69 79h12l-6 10Z" fill="#fcdfbd" />
        <path d="M72 84h6l-3 5Z" fill="#625596" />
      </g>
    </g>
  );
}
const drawings = { 'daily-plan': Calendar, projects: Project, 'weekly-report': Report };
export function IdeaDrawing({ id }: { id: keyof typeof drawings }) {
  const Drawing = drawings[id];
  return (
    <svg
      className="idea-drawing"
      aria-hidden="true"
      viewBox="0 0 100 100"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <Drawing />
    </svg>
  );
}
