(function(){
if(window.parent===window)return;
var seq=0,initId=0,root=document.documentElement;
function post(m){window.parent.postMessage(m,"*")}
function req(method,params){var id=++seq;post({jsonrpc:"2.0",id:id,method:method,params:params});return id}
function note(method,params){post({jsonrpc:"2.0",method:method,params:params})}
function ctx(c){if(!c)return;if(c.theme==="dark"||c.theme==="light")root.setAttribute("data-theme",c.theme);var v=c.styles&&c.styles.variables;if(v)for(var k in v)if(v[k])root.style.setProperty(k,v[k])}
function size(){var r=document.body.getBoundingClientRect();note("ui/notifications/size-changed",{width:Math.ceil(r.width),height:Math.ceil(r.height)})}
window.addEventListener("message",function(e){if(e.source!==window.parent)return;var m=e.data;if(!m||m.jsonrpc!=="2.0")return;
if(m.id===initId&&m.result){ctx(m.result.hostContext);note("ui/notifications/initialized",{});size();return}
if(m.method==="ui/notifications/host-context-changed"){ctx(m.params);return}
if(m.method==="ui/notifications/tool-result"){var v=m.params&&m.params._meta&&m.params._meta["topics/view"];var slot=document.getElementById("view");if(v&&typeof v.html==="string"&&slot){slot.innerHTML=v.html;slot.removeAttribute("aria-busy");size()}}});
document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;e.preventDefault();req("ui/open-link",{url:a.href})});
initId=req("ui/initialize",{protocolVersion:"2026-01-26",appInfo:{name:"topics-view",version:"1.0.0"},appCapabilities:{availableDisplayModes:["inline"]}});
if(window.ResizeObserver)new ResizeObserver(size).observe(document.body);
})();