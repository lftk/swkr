interface ParsedSlackCurl {
  token: string;
  cookieD: string;
  apiBaseUrl?: string;
}

/**
 * Parse `xoxc-...` token and `d=xoxd-...` cookie from a browser-copied Slack cURL command.
 */
export function parseSlackCurl(curlText: string): ParsedSlackCurl {
  const tokenMatch = curlText.match(/xoxc-[A-Za-z0-9-]+/);
  if (!tokenMatch) {
    throw new Error(
      "Could not find xoxc-... token in cURL input. Copy a Slack /api/ request with a token in its payload.",
    );
  }

  const cookieMatch = curlText.match(/(?:^|[\s;'"])d=(xoxd-[A-Za-z0-9%._+/=-]+)/);
  if (!cookieMatch?.[1]) {
    throw new Error(
      "Could not find d=xoxd-... cookie in cURL input. Copy the full request including cookies.",
    );
  }

  const urlMatch = curlText.match(/https:\/\/([a-zA-Z0-9.-]+\.slack\.com)\/api\//);
  const apiBaseUrl = urlMatch ? `https://${urlMatch[1]}/api` : undefined;

  return {
    token: tokenMatch[0],
    cookieD: cookieMatch[1],
    apiBaseUrl,
  };
}
