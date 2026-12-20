const art={together:'art/together.webp',rest:'art/rest.webp',ready:'art/ready.webp',ticket:'art/ticket.webp',key:'art/key.webp',bye:'art/bye.webp',audience:'art/audience.webp',error:'art/error.webp',host:'art/host.webp',guest:'art/guest.webp',poster:'art/poster.webp'};
const scenes={home:'首页',error:'链接错误',wait:'等搭档',invite:'邀请票',private:'管理票',guest:'等房主',ready:'两人入座',cinema:'放映中',resume:'接着看',end:'散场'};
const ids=Object.keys(scenes), $=id=>document.getElementById(id);
const paths={right:'M4 12h16m-6-6 6 6-6 6',left:'M20 12H4m6 6-6-6 6-6',link:'M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3M16 13l3-3a4 4 0 0 0-6-6l-3 3',plus:'M12 4v16M4 12h16',tick:'M4 12l5 5L20 6',lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',ticket:'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zM15 5v3m0 3v2m0 3v3',play:'M6 4v16l14-8z',pause:'M7 5h3v14H7zM15 5h3v14h-3z',max:'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5',copy:'M9 9h12v12H9zM15 5V3H3v12h2',close:'M5 5l14 14M19 5 5 19',guest:'M15 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M3 21a8 8 0 0 1 12-6m4-2v8m-4-4h8',film:'M3 5h18v14H3zM7 5v14m10-14v14M3 10h4m10 0h4M3 14h4m10 0h4'};
function icon(name){return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}" fill="${['play','pause'].includes(name)?'currentColor':'none'}"/></svg>`}
function btn(target,text,style='action'){return `<button class="${style}" data-go="${target}">${text}</button>`}
function face(role){return `<span class="avatar ${role}"><img alt="" src="${art[role]}"></span>`}
function seats(h,g){return '<div class="seatline">'+[h,g].map((s,i)=>`<div class="seat">${face(i?'guest':'host')}<div><b>${i?'搭档':'房主'}</b><small class="${s==='待入座'?'':'ok'}">${s}</small></div></div>`).join('')+'</div>'}
function draw(id,alt){return '<img class="duo" src="'+art[id]+'" alt="'+alt+'">'}
function bedtime(){return '<div class="bed">'+draw('rest','顶着桃子的白猫和灰猫靠在一起睡着了，爪子边是按下暂停的遥控器。')+'<svg class="dusk" viewBox="0 0 90 70" aria-hidden="true"><path d="M39 6a20 20 0 1 0 22 28A23 23 0 0 1 39 6" fill="#ffe49e" stroke="none"/><path d="M71 8v12m-6-6h12M14 49v10m-5-5h10" stroke="#ffebc8" stroke-width="4"/></svg></div>'}
function bookmark(){return '<div class="bookmark"><img src="'+art.poster+'" alt=""><div><strong>'+name+'</strong>'+progress()+'</div></div>'}
function solo(guest){
 const cat=`<img src="${art[guest?'guest':'host']}" alt="${guest?'灰猫':'白猫'}坐在自己的座位上">`,empty=`<div class="empty">${icon('plus')}${guest?'等房主':'等搭档'}</div>`;
 return `<div class="slot">${guest?empty+cat:cat+empty}</div>`+seats(guest?'待入座':'已入座',guest?'已入座':'待入座')
}
const name='开往海边的列车',lengthSec=1960;
const film=`<div class="film"><img class="cover" src="${art.poster}" alt=""><div><strong>${name}</strong><small>示例影片 · 1080P</small></div><span>${icon('film')}32:40</span></div>`;
const time=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(Math.floor(n)%60).padStart(2,'0');
let scene='',pos=728,running=false,timer,draft='',role='host',resuming=false;
function menu(open){$('list').hidden=!open;$('menu').setAttribute('aria-expanded',String(open))}
function compose(title,artwork,body){return `<h1>${title}</h1><div class="scene">${artwork}</div><div class="panel">${body}</div>`}
function source(invalid){
 return compose(invalid?'再看下链接？':'坐一起，<br>看个片<em>！</em>',invalid?draw('error','白猫举起放大镜，灰猫拿着缺角的电影票。'):draw('together','白猫头顶桃子，和灰猫一起吃爆米花。'),`<form id="create" novalidate><div class="source">${icon('link')}<input id="url" type="url" placeholder="粘贴 B 站视频链接" aria-label="B 站视频链接" maxlength="2048" aria-describedby="hint" aria-invalid="${invalid}" autocomplete="off"><button>开个房间 ${icon('right')}</button></div></form><p id="hint" role="status" class="hint ${invalid?'err':''}">${invalid?'请粘贴完整的 B 站视频链接，再试一次。':'把观看链接发给搭档，两个人就能一起看了。'}</p>${btn('wait',icon('play')+'用示例影片体验','text')}`)
}
function pass(priv){
 const who=priv?'房主':'搭档',kind=priv?'管理':'观看';
 return compose(priv?'这张自己留':'一起看这部？',`<div class="counter"><img class="clerk" src="${priv?art.key:art.ticket}" alt="${priv?'白猫抱着房间的金钥匙':'灰猫递出一张紫色观影票'}"><div class="pass"><div class="topline"><span>${icon(priv?'lock':'ticket')}${who}${kind}票</span><small>${priv?'01 房主席':'02 搭档席'}</small></div><div class="perforation"></div><div class="stub"><img src="${art.poster}" alt=""><div><strong>${name}</strong><small>32:40　·　1080P</small></div><i class="code"></i></div></div></div>`,`<p>${priv?'用管理链接回来续播或管理房间。请只留给自己。':'把这张票发给搭档，点开链接就能入座。'}</p><button class="action" id="copy">${icon('copy')}复制${kind}链接</button><p role="status" id="copyresult"></p><div class="links">${btn('wait','回到房间','text')}${priv?'':btn('ready','模拟搭档入座 '+icon('right'),'text')}</div>`)
}
function player(){
 return `<div class="theater"><div class="screen" id="screen"><img src="${art.poster}" alt="示例影片画面，海边的落日和列车"><button id="screenToggle" aria-label="播放或暂停"></button><div class="controls"><button id="toggle"></button><time id="now"></time><input id="seek" type="range" min="0" max="1960" aria-label="调整播放进度" value="${pos}"><time>32:40</time><button id="max" aria-label="切换大屏">${icon('max')}</button></div></div>
 <div class="row meta"><div><h2>${name}</h2><p id="status"></p></div><div class="pair"><img class="audience" src="${art.audience}" alt="两只猫并排坐着看银幕的背影"></div><button class="ghost" id="exit">离场</button></div></div>`
}
function progress(){return `<div class="resume"><div class="row"><span>上次看到 <strong>${time(pos)}</strong></span><span>32:40</span></div><div class="track"><i style="width:${pos/lengthSec*100}%"></i></div></div>`}
function render(key){
 switch(key){
 case 'home':case 'error':return source(key==='error');
 case 'wait':return compose('给搭档留了座',solo(false),film+btn('invite',icon('guest')+'邀请搭档')+`<div class="links">${btn('private',icon('lock')+'保存管理链接','text')}${btn('ready','模拟搭档入座 '+icon('right'),'text')}</div>`);
 case 'invite':case 'private':return pass(key==='private');
 case 'guest':return compose('等房主入座',solo(true),film+'<p>你已入座。房主回来后，就能一起开场。</p>'+btn('ready','模拟房主入座 '+icon('right')));
 case 'ready':return compose('两个人，刚刚好',draw('ready','两只猫碰爪击掌，一颗爆米花飞了起来。')+seats(role==='guest'?'已准备':'待确认',role==='guest'?'待确认':'已准备'),film+(resuming?progress():'')+btn('cinema',icon('play')+(role==='guest'?'加入观看':resuming?'确认续播':'开始一起看'))+'<p>双方确认后，两边会从同一处开始播放。</p>');
 case 'cinema':return player();
 case 'resume':return compose('下次接着看',bedtime(),bookmark()+btn('ready',icon('play')+'继续播放')+`<div class="links">${btn('home','返回首页','text')}</div>`);
 case 'end':return compose('下次还坐一起！',draw('bye','放映结束，爆米花桶空了，两只猫一起挥手道别。'),'<p>本场放映已结束，原来的链接已失效。</p>'+btn('home','再开一个房间 '+icon('right')))
 }
}
function refresh(){
 $('now').textContent=time(pos);$('seek').value=pos;$('seek').style.setProperty('--pos',pos/lengthSec*100+'%');
 $('toggle').innerHTML=icon(running?'pause':'play');$('toggle').setAttribute('aria-label',running?'暂停':'播放');
 $('screenToggle').innerHTML=running?'':icon('play');$('status').textContent='示例画面 · '+(running?'两人同步播放中':'两人已暂停')
}
function toggle(){running=!running;refresh()}
function go(key,navigation=false){
 if(!ids.includes(key))key='home';
 const previous=scene;scene=key;if(previous==='error'&&key==='home')draft='';clearInterval(timer);menu(false);
 if($('modal').open)$('modal').close();
 if(key==='guest')role='guest';else if(!['ready','cinema'].includes(key)||navigation)role='host';
 if(key==='ready')resuming=previous==='resume'&&!navigation;
 if(key==='resume'&&(navigation||previous!=='cinema'))pos=728;
 if(key==='cinema'&&(navigation||previous!=='ready'))pos=728;
 if(key==='cinema'&&!navigation&&previous==='ready'&&!resuming)pos=0;
 document.body.className=['cinema','resume'].includes(key)?'dark':'';document.body.dataset.page=key;
 $('identity').innerHTML=['home','end','error'].includes(key)?'':face(role)+(role==='guest'?'搭档':'房主');
 $('content').innerHTML=render(key);
 $('caption').innerHTML=String(ids.indexOf(key)+1).padStart(2,'0')+' / '+ids.length+'<b>'+scenes[key]+'</b>';
 [...$('list').children].forEach(b=>b.setAttribute('aria-current',String(b.dataset.go===key)));
 if($('url')){
 $('url').value=key==='error'?(draft||'https://www.bilibili.com/video/') : draft;
 $('url').oninput=e=>{draft=e.target.value;if($('url').getAttribute('aria-invalid')==='true'){$('url').setAttribute('aria-invalid','false');$('hint').textContent='修正后再点「开个房间」。';$('hint').classList.remove('err')}};
 $('create').onsubmit=e=>{e.preventDefault();draft=$('url').value.trim();let ok=false;try{const u=new URL(draft);ok=['http:','https:'].includes(u.protocol)&&(u.hostname==='b23.tv'&&u.pathname.length>1||/(^|\.)bilibili\.com$/i.test(u.hostname)&&/^\/(video\/(BV[\w]{10}|av\d+)|bangumi\/play\/(ep|ss)\d+)/i.test(u.pathname))}catch{}if(ok)go('wait');else{go('error');$('url').value=draft;$('url').focus();$('url').select()}}
 }
 if($('copy'))$('copy').onclick=async()=>{const address=location.href.split('#')[0]+(key==='private'?'#resume':'#guest');try{if(location.protocol==='file:')throw Error();await navigator.clipboard.writeText(address);if(scene===key)$('copyresult').textContent='已复制演示链接，仅用于预览。'}catch{if(scene===key){$('copyresult').textContent='可直接预览这张票对应的页面。';$('copyresult').insertAdjacentHTML('beforeend',btn(key==='private'?'resume':'guest','打开演示页','text'))}}};
 if(key==='cinema'){
 running=!navigation&&previous==='ready';refresh();
 $('toggle').onclick=$('screenToggle').onclick=toggle;$('seek').oninput=e=>{pos=+e.target.value;refresh()};
 $('max').onclick=()=>$('screen').classList.toggle('wide');
 $('exit').onclick=()=>{running=false;refresh();$('modal').innerHTML=`<h2 id="dialogTitle">${role==='host'?'要结束这场吗？':'先离开座位？'}</h2><p>两个人都离开后，会保存播放进度。</p>${role==='host'?'<p>结束房间后，两人的链接都会失效。</p>':''}<button class="action" id="stay">继续观看</button>${btn(role==='host'?'resume':'guest','仅离开房间','ghost')}${role==='host'?btn('end','结束房间','text'):''}`;$('modal').showModal();$('stay').onclick=()=>{$('modal').close();toggle()}};
 timer=setInterval(()=>{if(running){pos++;if(pos>=lengthSec)go('end');else refresh()}},1000)
 }
 if(previous){$('content').focus({preventScroll:true});scrollTo(0,0)}
}
$('list').innerHTML=ids.map((k,i)=>btn(k,'<small>'+String(i+1).padStart(2,'0')+'</small>'+scenes[k],'item')).join('');
$('menu').onclick=()=>menu($('list').hidden);
document.addEventListener('click',e=>{const b=e.target.closest('[data-go]');if(b){go(b.dataset.go,!!b.closest('#list'));return}if(!e.target.closest('.head-right'))menu(false)});
function step(n){go(ids[(ids.indexOf(scene)+n+ids.length)%ids.length],true)}
$('next').innerHTML=icon('right');$('prev').innerHTML=icon('left');$('next').onclick=()=>step(1);$('prev').onclick=()=>step(-1);
document.addEventListener('keydown',e=>{if($('modal').open)return;if(e.key==='Escape'){menu(false);$('screen')?.classList.remove('wide')}if(e.target.tagName==='INPUT')return;if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();step(e.key==='ArrowLeft'?-1:1)}});
addEventListener('hashchange',()=>go(location.hash.slice(1),true));go(location.hash.slice(1),true)
