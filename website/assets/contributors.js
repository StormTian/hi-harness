const zh = document.documentElement.lang === 'zh-CN';
const repo = 'https://github.com/hi-harness/hi-harness';
const search = document.querySelector('.lookup input');
const dialog = document.querySelector('dialog');
const results = document.getElementById('results');
const everyone = document.getElementById('everyone');
const recent = document.getElementById('recent');
const dateFormat = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', {
  month: 'short',
  day: 'numeric',
});
const external = (href, label) => {
  const a = document.createElement('a');
  a.target = '_blank';
  a.rel = 'noopener';
  a.href = href;
  a.textContent = label;
  return a;
};
function portrait(person) {
  const img = new Image();
  img.src = person.img;
  img.alt = '';
  img.className = 'portrait';
  return img;
}
function face(person, inArt = false) {
  const button = document.createElement('button');
  button.className = inArt ? 'featured' : 'member';
  button.setAttribute('aria-label', person.name);
  button.setAttribute('aria-haspopup', 'dialog');
  const name = document.createElement('span');
  name.textContent = person.name;
  button.append(portrait(person), name);
  button.onclick = () => showPerson(person);
  return button;
}
function merge(pr, person) {
  const a = external(repo + '/pull/' + pr.n, '');
  a.className = 'merge';
  const title = document.createElement('span');
  title.textContent = pr.t;
  const meta = document.createElement('small');
  meta.textContent = (person ? person.name + '  /  ' : '') + '#' + pr.n;
  title.append(meta);
  const time = document.createElement('time');
  time.dateTime = pr.date;
  time.textContent = dateFormat.format(new Date(pr.date));
  if (person) a.append(portrait(person));
  a.append(title, time);
  return a;
}
function showPerson(person) {
  const identity = document.createElement('div');
  identity.className = 'identity';
  const name = document.createElement('h2');
  name.id = 'member-name';
  name.textContent = person.name;
  name.append(
    external('https://github.com/' + person.name, zh ? 'GitHub 主页 ↗' : 'GitHub profile ↗'),
  );
  identity.append(portrait(person), name);
  const details = document.getElementById('details');
  details.replaceChildren(identity);
  if (person.prs.length) {
    const h = document.createElement('h3');
    h.textContent = zh ? '最近合并的 PR' : 'Recently merged PRs';
    details.append(h, ...person.prs.slice(0, 3).map((p) => merge(p)));
  }
  const link = person.prs.length
    ? external(
        repo + '/pulls?q=is%3Apr+is%3Amerged+author%3A' + person.name,
        zh ? '查看全部已合并的 PR ↗' : 'All merged PRs ↗',
      )
    : external(
        repo + '/commits/main/?author=' + person.name,
        zh ? '查看提交记录 ↗' : 'View commits ↗',
      );
  link.className = 'history-link';
  details.append(link);
  dialog.showModal();
}
dialog.querySelector('.close').onclick = () => dialog.close();
dialog.onclick = (e) => {
  if (e.target === dialog) dialog.close();
};

function render(people) {
  function display() {
    const query = search.value.trim().replace(/^@/, '').toLowerCase();
    const subset = people.filter((p) => p.name.toLowerCase().includes(query));
    document.getElementById('total').textContent = subset.length;
    const wall = everyone.getAttribute('aria-pressed') === 'true';
    results.className = wall ? 'avatars' : 'changes';
    const rows = wall
      ? subset.map((p) => face(p))
      : subset
          .flatMap((person) => person.prs.map((pr) => ({ person, pr })))
          .sort((a, b) => b.pr.date.localeCompare(a.pr.date))
          .slice(0, 12)
          .map(({ pr, person }) => merge(pr, person));
    results.replaceChildren(...rows);
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.textContent = zh
        ? wall
          ? '没有找到匹配的贡献者'
          : '没有匹配的合并记录'
        : wall
          ? 'No matching contributors'
          : 'No matching merges';
      results.append(empty);
    }
  }
  for (const button of [everyone, recent]) {
    button.onclick = () => {
      for (const tab of [everyone, recent])
        tab.setAttribute('aria-pressed', String(button === tab));
      display();
    };
  }
  search.oninput = display;
  display();

  // The homepage mark on a contribution grid. Coordinates follow signature.js.
  const art = document.querySelector('.mosaic');
  const ctx = art.querySelector('canvas').getContext('2d');
  const mark = new Path2D(
    'M48 151C54 123 63 80 70 55 M56 114C61 85 85 80 92 95C101 109 77 142 98 149C109 153 116 147 120 140 M134 92C133 102 125 127 126 137C126 153 142 156 157 143',
  );
  ctx.lineWidth = 24;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const blues = ['#9ac8ff', '#69a9ff', '#458bff', '#2b76fc', '#175ddd'];
  for (let x = 10; x < 1200; x += 20) {
    for (let y = 10; y < 640; y += 20) {
      const u = (x - 600) / 4 + 102,
        v = (y - 320) / 4 + 103;
      const ink = ctx.isPointInStroke(mark, u, v) || Math.hypot(u - 140, v - 57) < 13;
      const fade = 1 - ((x - 600) / 592) ** 2 - ((y - 320) / 325) ** 2;
      const seed = Math.abs(Math.sin(x * 1.1 + y * 6.8) * 837.7) % 1;
      if (!ink && (fade < 0 || seed > 0.65 + fade * 0.4)) continue;
      const side = ink ? 16.4 : seed < 0.14 ? 14 : 6;
      ctx.fillStyle = ink
        ? blues[Math.min(4, Math.floor((y / 640) * 2.6 + seed * 2.8))]
        : '#579bfa';
      ctx.globalAlpha = ink ? 1 : Math.min(1, fade * 2.2) * (seed < 0.14 ? 0.18 + seed : 0.23);
      ctx.beginPath();
      ctx.roundRect(x - side / 2, y - side / 2, side, side, side * 0.25);
      ctx.fill();
    }
  }
  for (const [index, x, y, size] of [
    [4, 13, 44, 54],
    [2, 28, 18, 45],
    [11, 78, 20, 60],
    [0, 89, 51, 44],
    [13, 78, 81, 53],
    [5, 23, 77, 62],
  ]) {
    if (!people[index]) continue;
    const img = face(people[index], true);
    img.style.cssText = 'left:' + x + '%;top:' + y + '%;width:' + size / 6 + '%';
    art.append(img);
  }
}

async function loadContributors() {
  const response = await fetch('/assets/contributors.json', {
    cache: 'no-cache',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Contributors HTTP ' + response.status);
  const data = await response.json();
  if (!Array.isArray(data.people) || !data.people.length) throw new Error('Missing contributors');
  return data;
}

const snapshot = await loadContributors().catch((error) => {
  console.error(error);
  const message = document.createElement('p');
  message.append(
    external(
      repo + '/graphs/contributors',
      zh ? '在 GitHub 查看贡献者 ↗' : 'View contributors on GitHub ↗',
    ),
  );
  results.replaceChildren(message);
});
if (snapshot) {
  const updated = document.getElementById('updated');
  updated.dateTime = snapshot.updated;
  updated.textContent = snapshot.updated.slice(0, 10);
  document.querySelector('.filters').hidden = false;
  render(snapshot.people);
}
