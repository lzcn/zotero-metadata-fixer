// The capability never enters the publisher tab.
if (window.top === window && location.pathname === "/metadata-fixer/start")
  chrome.runtime.sendMessage({ action: "start", hash: location.hash });
