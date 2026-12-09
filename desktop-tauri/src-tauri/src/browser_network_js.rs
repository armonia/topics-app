//! In-page fetch/XHR log read by `browser_network` on the native pane.

/// Installed as its own init script, next to the console proxy.
pub(crate) const NETWORK_PROXY_JS: &str = r#"(function(){
  // Network log for browser_network: fetch + XHR wrapped, buffered in window.__topicsNetwork.
  // Error responses keep a truncated body so a rate limit can be diagnosed.
  var N=window.__topicsNetwork=[];
  function rec(e){N.push(e);if(N.length>500)N.shift();return e;}
  function errBody(e,r){try{r.text().then(function(t){e.body=String(t).slice(0,1000)},function(){})}catch(x){}}
  var F=window.fetch;
  if(F){window.fetch=function(i,init){
    var t0=Date.now(),u,m;
    try{u=typeof i==='string'?i:(i&&i.url)||String(i);m=((init&&init.method)||(i&&i.method)||'GET').toUpperCase();}catch(x){u='';m='GET';}
    var e=rec({startedAt:t0,method:m,url:String(u),resourceType:'fetch'});
    var p=F.apply(this,arguments);
    p.then(function(r){e.status=r.status;e.durationMs=Date.now()-t0;if(r.status>=400)errBody(e,r.clone());},
      function(err){e.failure=String(err&&err.message||err);e.durationMs=Date.now()-t0;});
    return p;};}
  var X=window.XMLHttpRequest&&XMLHttpRequest.prototype;
  if(X){var oo=X.open,os=X.send;
    X.open=function(m,u){try{this.__tn={startedAt:0,method:String(m).toUpperCase(),url:String(u),resourceType:'xhr'};}catch(x){}return oo.apply(this,arguments);};
    X.send=function(){var self=this,e=self.__tn;
      if(e){e.startedAt=Date.now();rec(e);
        self.addEventListener('loadend',function(){e.durationMs=Date.now()-e.startedAt;
          if(self.status){e.status=self.status;if(self.status>=400){try{e.body=String(self.responseText).slice(0,1000)}catch(x){}}}
          else e.failure='network error';});}
      return os.apply(this,arguments);};}
})();"#;
