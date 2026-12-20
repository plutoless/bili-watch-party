const fs=require('node:fs');
process.chdir(__dirname);
const read=f=>fs.readFileSync(f,'utf8');
function embed(s){return s.replace(/art\/[a-z]+\.(webp|woff2)/g,(f,ext)=>'data:'+(ext==='webp'?'image/webp':'font/woff2')+';base64,'+fs.readFileSync(f).toString('base64'))}
let out=read('index.html').replace('<link rel="stylesheet" href="room.css"><link rel="stylesheet" href="layout.css">',()=>'<style>'+embed(read('room.css')+read('layout.css'))+'</style>').replace('<script src="room.js"></script>',()=>'<script>'+embed(read('room.js'))+'</script>');
fs.writeFileSync('../Peach-Room.html',out+'\n<!-- '+read('FONT-LICENSE')+' -->');
