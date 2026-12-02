// Analytics gate (owner, 2 Dec 2026): from 24 Nov a crawler in Beijing (Chrome on "laptop", no referrer, one page per visit) made
// about 69% of Umami visitors, all the /embed#builder "visits" and every embed_view event. It is kept out of the counts here, in the
// browser, before anything is sent: automated browsers (navigator.webdriver, "Headless" user agents) and browsers set to China
// Standard Time (Asia/Shanghai / Asia/Urumqi; the site had about 10 real visitors a week from China before the crawler). The site
// itself is unchanged for them; only Umami and Google Analytics skip them.
//
// BOT_GATE_JS defines window.__slAnalyticsOk (true = count this visitor) and window.__slUmamiBeforeSend (Umami's
// data-before-send hook: returning a falsy value drops the event). Load it before both analytics scripts.
export const BOT_GATE_JS = `(function(){var ok=true;try{var n=navigator,ua=n.userAgent||"",tz="";try{tz=Intl.DateTimeFormat().resolvedOptions().timeZone||""}catch(e){}if(n.webdriver||/Headless|PhantomJS|Puppeteer|Playwright/i.test(ua)||tz==="Asia/Shanghai"||tz==="Asia/Urumqi"||tz==="Asia/Chongqing"||tz==="Asia/Harbin")ok=false}catch(e){}window.__slAnalyticsOk=ok;window.__slUmamiBeforeSend=function(t,p){return window.__slAnalyticsOk===false?null:p}})()`;
