(function(){
  "use strict";
  var key="dkp_site_visitor_session_v1";
  var visitorId;
  try {
    visitorId=sessionStorage.getItem(key);
    if(!visitorId){
      visitorId=(window.crypto&&crypto.randomUUID)?crypto.randomUUID():(Date.now().toString(36)+"-"+Math.random().toString(36).slice(2)+"-"+Math.random().toString(36).slice(2));
      sessionStorage.setItem(key,visitorId);
    }
  } catch (_) { return; }
  var pagePath=location.pathname.slice(0,500)||"/";
  function send(eventType){
    try {
      fetch("/api/site-visitors/event",{
        method:"POST",
        credentials:"same-origin",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({visitorId:visitorId,eventType:eventType,pagePath:pagePath}),
        keepalive:eventType==="page_view"
      }).catch(function(){});
    } catch (_) {}
  }
  send("page_view");
  window.setInterval(function(){
    if(document.visibilityState==="visible")send("heartbeat");
  },30000);
  document.addEventListener("visibilitychange",function(){
    if(document.visibilityState==="visible")send("heartbeat");
  });
})();