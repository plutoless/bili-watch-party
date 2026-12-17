let demoFlow=false,ix=0,current='home',pos=252,desired=672,draft='',returnTo='playing',timer,notify,advance,conceal=false;
const has=s=>s.split(' ').includes(current), byId=id=>rows.findIndex(r=>r[0]===id), num=n=>String(n+1).padStart(2,'0');
const btn=(a,t,style='primary')=>'<button class="'+style+'" data-act="'+a+'">'+t+'</button>';
const progress=(v,kind='')=>'<div class="track '+kind+'"><i style="width:'+v+'%"></i></div>';
const cols=(a,b)=>'<div class="cols">'+a+b+'</div>';
const title='晚安，地球',duration=686;
function ticket(quality=true){
 return '<div class="stub"><span class="stubart">'+filmArt+'</span><div><b>'+title+'</b><small>第 2 集 · 月光列车</small></div><aside>11:26<small>'+(quality?'1280 × 720':'画质待确认')+'</small></aside></div>'
}
function render(id,auto=false){
 clearTimeout(timer);clearInterval(advance);
 ix=Math.max(byId(id),0);let [key,label,heading,sub,primary,dest,role]=rows[ix]; current=key;
 const group=Math.floor(ix/6),guest=role==='搭档'||(auto&&viewGuest&&has('paused seek fullscreen clean playing applying rejoining pair connecting lights snack')),hero=group===0&&ix<4,link=has('share copied private manual'),cin=!heading;
 if(guest)viewGuest=true;else if(!has('share private copied'))viewGuest=false;
 const dim=cin||has('lights parking parked gpause resume reguest timeout');
 const wait=has('invite wait hidden share copied manual private');
 const complete=has('finished gfinished'), terminal=group>=9&&!cin||has('old load'),warn=has('failed unavailable unsupported repair grepair timeout guestfail gtimeout interrupted media');
 const prep=group===2&&id!=='ready'||id==='repairing';
 const notice=has('pair connecting reconnect publish load queue unknown parking ending lights rejoining applying repairing');
 const classic=has('home creating bad offline');
 const muteSetup=has('parking ending lights load queue publish unknown');
 const bg=terminal&&!complete?'paper':warn?'peach':link?'lilac':'';
 mode=cin?'projector':dim?'dark':wait?'waiting':id==='snack'?'snack':hero||complete?'home':'paired';
 paused=true;boop=enter=pop=-99;mouse.until=-5;scored=true;then=now;
 $('#burst').replaceChildren();$('#toast').hidden=true;
 document.body.className=[mode,bg,dim?'dark':'',classic?'classic':'',terminal?'terminal':'',complete?'complete':'',link?'links':'',prep?'prep':'',cin?'cinema':'',proof?'proof':'',id==='fullscreen'?'full':'',id==='clean'?'clean':'',id==='lights'?'lights':'',id==='snack'?'snacking':'',id==='manual'?'manualcopy':'',id==='private'?'management':'',warn?'warning':''].join(' ');
 $('meta[name=theme-color]').content=dim?'#17112e':'#fff0ac';
 $('#role').innerHTML=hero?'':(role==='访客'?'访客':face(guest)+(guest?'搭档':role||'房主'));
 $('#role').title=label;
 $('#headline').innerHTML=(heading||'').replace('|','<br>').replace(/([。！…？])$/,'<em>$1</em>');
 $('#head').style.setProperty('--chars',Array.from((heading||'').replace('|','')).length);
 $('main').insertBefore($('#visual'),$('#panel'));$('#layer').hidden=true;$('#layer').innerHTML='';$('#cinema').innerHTML='';$('#panel').innerHTML='';$('#extra').innerHTML='';
 $('#seat').dataset.act=id==='wait'?'pair':'guest';$('#seat').innerHTML='<b>＋</b>等你入座';
 if(id==='hidden'){$('#seat').innerHTML='<b>☾</b>暂时离开';$('#seat').dataset.act='connecting'}
 $('.one').textContent=has('repair grepair repairing permit await')?'♫':has('failed guestfail unavailable gtimeout interrupted unsupported taken noaccess missing bad offline expired late media timeout moved unconfirmed')?'？':has('parked gpause queue parking')?'Z':'✦';
 $('.two').textContent=has('repair grepair repairing permit await')?'♪':has('parked gpause queue parking')?'z':'✦';
 if(!renderer)$('#still').style.clipPath=wait?'inset(0 50% 0 0)':'none';
 if(cin){project(id,guest);$('#cinema').insertBefore($('#visual'),$('.details'))}
 else if(hero){
   $('#panel').innerHTML='<form id="build"><div class="field">'+I('link')+'<input maxlength="2048" aria-label="B 站视频链接" inputmode="url" placeholder="粘贴 B 站视频链接" autocomplete="off" spellcheck="false"><button '+(id==='creating'?'disabled':'')+'>'+(id==='creating'?'建房中…':id==='offline'?'重试':'开个房间')+I('arrow')+'</button></div></form>'+(id!=='home'?'<p class="hint '+(id==='creating'?'':'invalid')+'">'+sub+'</p>':btn('createDemo',I('play')+' 试试示例影片','text demo'));
   $('#build input').value=draft||(id==='home'?'':id==='bad'?'bili／…':'https://www.bilibili.com/video/BVdemo');
   $('#build input').readOnly=id==='creating';
   $('#build').onsubmit=e=>{e.preventDefault();draft=$('#build input').value.trim();goTo(/^https?:\/\/([\w-]+\.)*(bilibili\.com|b23\.tv)\/.+/i.test(draft)?'creating':'bad',true)};
 }else{
  let p='',bottom='',art='',act=primary?btn(dest,primary+(id==='invite'?' '+I('send'):has('guest ready permit reguest')?' '+I('play'):' '+I('arrow'))):'';
  if(link){
   const priv=id==='private';
   art='<section class="pass"><div class="artpass"><strong>'+title+'</strong>'+filmArt+'</div><div class="passinfo"><div><b>'+I(priv?'lock':'ticket')+(priv?'房主管理链接':'搭档观看链接')+'</b><small>第 2 集 · 月光列车　 /　 11:26</small></div><div class="sidecode"></div></div></section>';
   p='<p class="hint">'+sub+'</p>'+(id==='manual'?'<input readonly class="manual" value="https://example.invalid/watch/demo" aria-label="演示链接">':'')+act+btn('invite','返回房间','text');
  }else{
   if(!terminal&&!has('snack lights'))p+=ticket(!has('queue download unknown failed guestfail'));
   if(complete)art='<div class="rain">✧　 <i>✺</i>　　　 ✷ 　 ✦</div>';
   if(has('parked gpause resume reguest timeout'))p+='<div class="bookmark"><div>上次看到 <b>04:12</b><span>明天 18:30 前可续播</span></div>'+progress(36.7)+'</div>';
   if(prep){
    const percent={download:38,process:62,repairing:42}[id];
    if(percent)p+='<div class="percent"><b>'+(id==='download'?'下载进度':'处理进度')+'</b><strong>'+percent+'%</strong></div>'+progress(percent);
    else p+=progress(37,'loop');
   }
   if(has('pair connecting ready joined wait hidden await reconnect permit resume reguest lights'))art='<div class="seats">'+face(0)+' 房主 · '+(has('joined ready')?'待确认':'已准备')+'<s></s>'+face(1)+' 搭档 · '+(id==='wait'?'待加入':id==='hidden'?'在后台':id==='await'||id==='permit'?'待授权':id==='reguest'?'待确认':'已准备')+'</div>';
   if(id==='snack')art='<div class="score">已接住 <b id="count">00</b> 颗</div>';
   p+='<p class="hint">'+(notice?'<i class="pulse"></i>':'')+sub+'</p>';
   if(guest&&dest==='cancel')act='';else if(dest==='cancel'||dest==='parked')act=btn(dest,primary,'outline');
   p+=act;
   if(has('invite wait ready'))bottom=cols(btn('private',I('lock')+' 保存管理链接','text'),btn(id==='wait'?'snack':id==='ready'?'share':'wait',id==='wait'?'接一颗爆米花':id==='ready'?'邀请搭档':'开始一起看 '+I('play'),'text'));
   if(has('joined snack'))bottom=btn(id==='snack'?'wait':'snack',id==='snack'?'回到房间':'接一颗爆米花','text');
   if(has('download queue process unknown publish')&&!guest)bottom=btn(id==='download'?'private':'share',id==='download'?'保存管理链接':'邀请搭档','text');
   if(has('wait'))bottom+=btn('cancel','取消开播','text small');
   if(id==='guest')bottom='<small class="rolehint">你将以搭档身份入座</small>';
   if(terminal&&!act&&!has('load ending'))bottom=btn('home','返回首页','text');
   if(has('gtimeout guestfail grepair gpause'))bottom='<small class="rolehint">房主操作后，这里会自动更新</small>';
   if(id==='repair'||id==='failed')bottom=btn('home','换个视频','text');
   if(has('repairing process'))bottom=btn('snack','等的时候，接颗爆米花','text');
  }
  $('#panel').innerHTML=p+bottom;$('#extra').innerHTML=art;
 }
 if(!proof&&(id==='pair'||complete)){enter=now;boop=now+.24;tone(300,510);tone(510,760,.17,.24)}
 if(id==='snack'){hit=0;throwCorn(1);if(proof)pop=now-.42}
 if(id==='lights')tone(620,180,.44);
 if(proof&&id==='pair')boop=now-.51;
 if(!proof&&auto){
 const n={load:'guest',creating:'invite',queue:'download',download:'process',process:'publish',publish:'ready',joined:'pair',pair:'connecting',connecting:'lights',lights:'playing',repairing:'pair',ending:'ended',parking:'parked',reconnect:'lights',resume:'reguest',wait:'pair',cancel:null,applying:'paused',rejoining:'playing'};
 if(demoFlow){n.creating='download';n.publish='invite'}
 if(id==='download'||id==='process'||id==='repairing'){
   const entered=performance.now();
   advance=setInterval(()=>{const v=Math.min(100,Math.floor((performance.now()-entered)/21));$('.percent strong').textContent=v+'%';$('.track i').style.width=v+'%'},58)
 }
 if(n[id])timer=setTimeout(()=>goTo(n[id],true),id==='wait'?5000:id==='lights'||id==='creating'?1300:2300)
 }
 $('#dock').innerHTML=btn('prev',I('back'))+btn('menu',I('list')+'<strong>'+num(ix)+'</strong> '+label)+btn('next',I('next'));
 $('#dock button').setAttribute('aria-label','上一稿');$('#dock button:last-child').setAttribute('aria-label','下一稿');
 $('#dock').title='查看全部设计稿';window.scrollTo(0,0);draw(elapsed())
}
function project(id,guest){
 const rest=has('paused seek notapplied uncertain applying end'),frozen=rest||has('rejoining renew renewhost'),expanded=id==='fullscreen';
 const msg={applying:'正在确认跳转位置…',notapplied:'没跳过去，仍停在原位置。',uncertain:'还没确认操作结果，暂时不能再操作。',rejoining:'正在重新连接…',renew:'本端播放授权已失效。',renewhost:'播放授权需要更新。',left:'搭档连接中断。',fullscreenerr:'无法切换全屏，仍可在这里观看。'}[id];
 const toggle=btn(rest?'play':'pause',I(rest?'play':'pause'),'switch');
 const controls='<div class="controls">'+toggle+'<span id="time">'+mclock(pos)+'</span><div class="timeline">'+progress(pos/6.86)+'</div><span>11:26</span>'+btn('openSeek',I('jump')+' 跳转','jump')+btn('expand',I(expanded?'min':'max'),'expand')+'</div>';
 $('#cinema').innerHTML='<div class="roomtop"><div class="flag"><i></i>'+(rest?'已暂停':frozen?'等待连接':'正在放映')+'</div><span>第 2 集 · 月光列车</span></div><div class="project '+(frozen?'frozen':'')+'">'+filmArt+'<button data-act="hide" class="screen" aria-label="显示或隐藏控件"></button>'+(rest?btn('play',I('play'),'bigplay'):'')+controls+'</div><div class="details"><div><h2>晚安，地球</h2><small>片源 1280 × 720　·　11:26</small></div><div class="peers">'+face(0)+face(1)+'<b>两人同看</b></div></div>'+(msg?'<div class="msg">'+msg+(id==='renew'?btn('gp','重试本端播放授权','text'):id==='renewhost'?btn('playing','重试播放授权','text'):'')+'</div>':'')+(!guest?'<div class="footlinks">'+btn('share',I('send')+' 邀请搭档','text')+btn('private',I('lock')+' 管理链接','text')+btn('end','结束房间','text')+'</div>':'');
 $('.switch').ariaLabel=rest?'播放':'暂停';$('.expand').ariaLabel=expanded?'退出全屏':'全屏';
 if(has('applying uncertain'))document.querySelectorAll('.switch,.jump,.bigplay').forEach(e=>e.disabled=true);
 if(!frozen&&!proof)advance=setInterval(()=>{pos+=1;if(pos>=duration){pos=252;goTo(guest?'gfinished':'finished');return}$('#time').textContent=mclock(pos);$('.timeline i').style.width=pos/6.86+'%'},1000);
 if(id==='seek'||id==='end'){
 let seek=id==='seek';
 $('#layer').hidden=false;
 $('#layer').innerHTML='<section class="sheet" role="dialog"><div class="sheethead"><b>'+(seek?'跳转播放进度':'结束这场放映？')+'</b>'+btn('close',I('x'),'close')+'</div>'+(seek?'<div class="seekdisplay"><output>'+mclock(desired)+'</output><small> / 11:26</small></div><input type="range" aria-label="选择两人的播放位置" min="0" max="685" value="'+desired+'"><p>两个人都会跳到这个位置。</p>'+btn('apply','跳到 '+mclock(desired)):'<p>房间会对两个人关闭，原链接也会失效。想之后续播，直接离开就好。</p>'+btn('ending','确认结束','primary danger')+btn('close','继续观看','text'))+'</section>';
 if(seek){let range=$('.sheet input');range.oninput=()=>{desired=+range.value;$('.sheet output').textContent=mclock(desired);$('.sheet .primary').textContent='跳到 '+mclock(desired);range.style.setProperty('--v',desired/6.85+'%')};range.oninput()}
 }
}
let viewGuest=false,fromRoom='invite',fromSnack='wait',origin='playing';
function goTo(id,auto=false){
 if($('#index').open)$('#index').close();
 if(byId(id)<0)return;
 if(auto&&id==='lights')pos=0;
 if(auto&&id==='resume')pos=252;
 if(!auto){demoFlow=false;viewGuest=false;pos=252;desired=672;draft='';returnTo='paused';origin='playing';fromRoom='invite';fromSnack='wait'}
 const url=new URL(location.href);url.searchParams.set('variant',id);try{history.replaceState(null,'',url)}catch{}
 render(id,auto)
}
function step(n){goTo(rows[(ix+n+rows.length)%rows.length][0])}
function flash(t){clearTimeout(notify);$('#toast').hidden=false;$('#toast').textContent=t;notify=setTimeout(()=>$('#toast').hidden=true,2300)}
function menu(){
 $('#index').innerHTML='<div class="directory"><div class="directorytop"><div><strong>一起看 · 设计目录</strong><small>03 碰头　/　'+rows.length+' 幅　·　模拟流程，不会创建真实房间</small></div>'+btn('dismiss',I('x'),'close')+'</div><section>'+groups.map((g,j)=>'<article><h3>'+g+'</h3>'+rows.slice(j*6,j*6+6).map(([id,name],k)=>btn('@'+id,'<small>'+num(j*6+k)+'</small>'+name,id===current?'chosen':'')).join('')+'</article>').join('')+'</section></div>';$('#index').showModal();$('.chosen').scrollIntoView({block:'center'})
}
function act(a){
 if(a[0]==='@')return goTo(a.slice(1));
 if(a==='menu'){clearTimeout(timer);clearInterval(advance);return menu()}if(a==='dismiss'){$('#index').close();return render(current,true)}
 if(a==='prev'||a==='next')return step(a==='prev'?-1:1);
 if(a==='select'){$('.manual').select();return}
 if(a==='toss')return throwCorn(1-receiver);
 if(a==='hide'){document.body.classList.toggle('clean');return}
 if(a==='openSeek'||a==='end'){returnTo=current;desired=Math.floor(pos);return goTo(a==='end'?'end':'seek',true)}
 if(a==='close')return goTo(returnTo,true);
 if(a==='apply'){pos=desired;return goTo(returnTo==='paused'?'paused':returnTo==='gp'?'gp':'playing',true)}
 if(a==='expand'){if(current!=='fullscreen')origin=current;return goTo(current==='fullscreen'?origin:'fullscreen',true)}
 if(a==='pause'){origin=viewGuest?'gp':current;return goTo('paused',true)}
 if(a==='play')return goTo(viewGuest?'gp':'playing',true);
 if(a==='snack')fromSnack=current;
 if(a==='wait'&&current==='copied'&&fromRoom!=='invite')return goTo(fromRoom,true);
 if(a==='wait'&&current==='copied')return goTo('invite',true);
 if(a==='wait'&&current==='snack')return goTo(fromSnack,true);
 if(a==='share'||a==='private')fromRoom=current;
 if(a==='invite'&&has('share private manual copied'))return goTo(fromRoom,true);
 if(a==='savedlink'){goTo(fromRoom,true);return flash('演示 · 管理链接已保存，仅供房主使用')}
 if(a==='copied'){goTo('copied',true);return flash('演示 · 未改动你的剪贴板')}
 if(a==='createDemo')demoFlow=true;
 if(a==='createDemo')draft='https://www.bilibili.com/video/BVdemo';
 if(a==='home'){demoFlow=false;draft='';pos=252;viewGuest=false}
 goTo(a==='createDemo'?'creating':a,true)
}
document.addEventListener('click',e=>{let b=e.target.closest('[data-act]');if(b)act(b.dataset.act);else if(e.target===$('#index')){$('#index').close();render(current,true)}});
$('#back').onclick=()=>act('home');
$('#index').oncancel=()=>render(current,true);
stage.onpointerup=e=>{if(e.target.closest('button'))return;point(e);if(mode==='snack')throwCorn(+(mouse.x>0));else{boop=now;tone(380,720,.13,.3)}};
document.addEventListener('keydown',e=>{if(e.target.matches('input,textarea,[contenteditable]')||$('#index').open)return;if(e.key==='ArrowLeft'||e.key==='ArrowRight')step(e.key==='ArrowLeft'?-1:1);if(e.key==='Escape'&&!$('#layer').hidden)act('close');if(e.key==='m')act('menu')});
window.gallery=rows;window.groups=groups;window.showPage=goTo;
const selected=new URLSearchParams(location.search).get('variant')||'home';render(selected);raf=requestAnimationFrame(frame);
