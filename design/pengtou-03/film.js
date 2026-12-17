const proof=new URLSearchParams(location.search).has('proof');
const shapes={arrow:'M5 12h14m-6-6 6 6-6 6',link:'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2m3 6a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',back:'M15 6l-6 6 6 6',next:'M9 6l6 6-6 6',play:'M6 4v16l13-8z',pause:'M8 5v14m8-14v14',down:'M5 9l7 7 7-7',max:'M3 9V4h6m6 0h6v5m0 6v5h-6m-6 0H3v-5',min:'M9 4v5H3m18 0h-6V4m0 16v-5h6M3 15h6v5',x:'M6 6l12 12M18 6 6 18',lock:'M7 10V7a5 5 0 0 1 10 0v3M4 10h16v11H4zM12 15v2',send:'M3 11 21 3l-7 18-3-8zM11 13 21 3',copy:'M9 9h11v12H9zM15 5V3H4v13h1',check:'M4 12l5 5L20 6',list:'M4 6h2m4 0h10M4 12h2m4 0h10M4 18h2m4 0h10',clock:'M12 2a10 10 0 1 1-.01 0M12 6v6l4 2',more:'M4 12h.1M12 12h.1M20 12h.1',jump:'M3 8h18M7 5v6m-4 5h18m-6-3v6',exit:'M13 4H4v16h9m-3-8h11m-4-4 4 4-4 4',ticket:'M2 5h20v5a2 2 0 0 0 0 4v5H2v-5a2 2 0 0 0 0-4zM15 8v1m0 4v2'};
function I(n){return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="'+(n==='play'?'currentColor':'none')+'" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="'+(n==='pause'||n==='more'?3.7:2)+'"><path d="'+shapes[n]+'"/></svg>'}
const repeat=(n,fn)=>Array.from({length:n},(_,i)=>fn(i)).join('');
const filmArt=`<svg class="frame" viewBox="0 0 1200 675" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg"><defs>
<linearGradient id="air" x2="0" y2="1"><stop stop-color="#101344"/><stop offset=".43" stop-color="#6156b1"/><stop offset=".71" stop-color="#f69d9b"/><stop offset="1" stop-color="#ef945d"/></linearGradient>
<linearGradient id="water" x2="0" y2="1"><stop stop-color="#ecabb3"/><stop offset=".55" stop-color="#665ca8"/><stop offset="1" stop-color="#2c245b"/></linearGradient>
<radialGradient id="glow"><stop stop-color="#ffeabb" stop-opacity=".76"/><stop offset="1" stop-color="#ffca8e" stop-opacity="0"/></radialGradient>
<linearGradient id="trail"><stop stop-color="#fff9be"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<g id="pine"><path fill="#141438" d="M0 0l-9 16h4l-9 15h6l-12 17h17v9h6v-9h17L8 31h6L5 16h4Z"/></g></defs>
<path fill="url(#air)" d="M0 0h1200v675H0z"/>
${repeat(186,i=>`<circle cx="${rnd()*1200}" cy="${rnd()*400}" r="${rnd()*1.85+.45}" opacity="${.36+rnd()*.63}" fill="#fff9d7"/>`)}
<g fill="#fffbcd">${repeat(12,i=>`<path transform="translate(${rnd()*1170} ${rnd()*297}) scale(${.42+rnd()*.7})" d="M0-9Q1 0 7 0Q0 1 0 9Q-1 0-7 0Q0-1 0-9"/>`)}</g>
<circle cx="815" cy="240" r="288" fill="url(#glow)"/><circle cx="815" cy="240" r="114" fill="#fff1b0"/>
<path fill="#ffd2ba" opacity=".38" d="M559 299q56-15 83-12 28-30 70-7 53-2 83 19m-633-53q38-6 57-15 23-19 45-9 54 9 115 24m536-60q70-20 87-17 20-22 56-4 29-3 129 21"/>
<g class="comet"><path d="M250 202l290-102-287 106Z" fill="url(#trail)"/><circle cx="251" cy="204" r="3" fill="white"/></g>
<path fill="#a776a1" d="M0 327l150-51 213 116 121-41 67 42 65-33 143 45 167-90 72-8 114-59 88 39v193H0Z"/>
<path fill="#625294" d="M0 257l216 77 107 72 116-21 169 69 176-23 229-85 120-2 67-34v195H0Z"/>
<path fill="url(#water)" d="M0 445h1200v230H0z"/>
${repeat(140,i=>`<rect x="${rnd()*1200}" y="${445+rnd()*205}" width="${rnd()*72+8}" height="${rnd()*2+1}" rx="2" opacity=".35" fill="#fff1ce"/>`)}
${repeat(53,i=>`<ellipse cx="${814+rnd()*80-40}" cy="${447+i*3.8}" rx="${rnd()*(85-i)+4}" ry="2" opacity=".75" fill="#fff4cd"/>`)}
<path fill="#39356d" d="M0 303l215 67 172 84 113 22-500 26zm1200 26-145 29-208 105 353 12z"/>
${repeat(61,i=>`<circle cx="${i*6}" cy="${456-rnd()*23}" fill="#ffd18a" r="2"/>`)}
<path d="M0 506H1200v16H0z" fill="#271d44"/>
${repeat(12,i=>`<path transform="translate(${100*i} 520)" fill="#271d44" d="M0 113V0h100v113H90V49Q90 9 50 9T10 49v64Z"/>`)}
<g class="train"><path d="M110 502v-22q0-15 19-15h479q37 0 63 30l4 7z" fill="#ffe9b3"/><path fill="#d34e39" d="M110 492h562v9H110zM115 470q3-8 23-8h463q24 0 38 8z"/>${repeat(4,i=>`<g transform="translate(${122+i*124} 475)"><path d="M-7 27V-9" stroke="#442858" stroke-width="4"/>${repeat(5,j=>`<rect x="${j*23}" width="17" height="12" rx="3" fill="#372958"/><path d="M${3+j*23} 8h10" stroke="#ffb15c" stroke-width="5"/>`)}</g>`)}
<path d="M617 475h30l15 14h-39Z" fill="#392544"/><path fill="url(#trail)" d="M662 495l150-29v45H662Z"/></g>
<path d="M0 500l135 41 129 94 460 31 283-87 193-56v152H0Z" fill="#141438"/>
${repeat(72,i=>{const x=rnd()*330;return `<use href="#pine" transform="translate(${i%2?1200-x:x} ${336+x*.9+rnd()*110}) scale(${3.75-x/115})"/>`})}
</svg>`;
const mclock=s=>String(Math.floor(s/60)).padStart(2,'0')+':'+String(Math.floor(s%60)).padStart(2,'0');
const face=k=>'<i class="face '+(k?'grape':'orange')+'"><i></i><i></i></i>';
