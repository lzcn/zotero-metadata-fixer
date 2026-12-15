chrome.runtime.onMessage.addListener((message, sender) => {
  if (
    message.action !== "start" ||
    sender.frameId !== 0 ||
    !sender.tab ||
    !sender.url
  )
    return;
  const url = new URL(sender.url);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== "/metadata-fixer/start" ||
    !/^#[a-f0-9-]{36}$/i.test(message.hash)
  )
    return;
  chrome.tabs.update(sender.tab.id, {
    url:
      chrome.runtime.getURL("transfer.html") +
      "#" +
      url.port +
      "/" +
      message.hash.slice(1),
  });
});
