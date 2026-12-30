const dnsLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const pushHost = new RegExp(
  `^(?:fcm\\.googleapis\\.com|(?:${dnsLabel}\\.)+(?:push\\.services\\.mozilla\\.com|push\\.apple\\.com|notify\\.windows\\.com))$`,
);

export function pushEndpoint(value: string): URL | undefined {
  if (value.length > 2048 || !/^https:\/\/[a-z\d.:-]+(?:[/?][!-~]*)?$/i.test(value) || /[^!-~]|[\\#]/.test(value)) {
    return undefined;
  }

  const url = URL.parse(value);

  if (
    url?.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    url.href.length <= 2048 &&
    pushHost.test(url.hostname)
  ) {
    return url;
  }

  return undefined;
}
