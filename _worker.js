
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      const envKey = env.URL302 ? 'URL302' : (env.URL ? 'URL' : null);

      if (envKey) {
        const URLs = await ADD(env[envKey]);
        const target = URLs[Math.floor(Math.random() * URLs.length)];

        return envKey === 'URL302'
          ? Response.redirect(target, 302)
          : fetch(new Request(target, request));
      }

      return new Response(await nginx(), {
        headers: {
          'Content-Type': 'text/html; charset=UTF-8',
        },
      });
    }

    const release = parseReleaseTarget(url.pathname, env);

    const headers = new Headers();
    let authTokenSet = false;
    let githubToken = '';

    if (env.TOKEN_PATH) {
      const configs = await ADD(env.TOKEN_PATH);

      let normalizedPathname;
      try {
        normalizedPathname = decodeURIComponent(
          url.pathname.toLowerCase()
        );
      } catch {
        return new Response('无效的URL编码', { status: 400 });
      }

      for (const pathConfig of configs) {
        const configParts = pathConfig.split('@');

        if (configParts.length !== 2) continue;

        const [requiredToken, pathPart] = configParts;
        const normalizedPath = '/' + pathPart.toLowerCase().trim();

        const pathMatches =
          normalizedPathname === normalizedPath ||
          normalizedPathname.startsWith(normalizedPath + '/');

        if (pathMatches) {
          const providedToken = url.searchParams.get('token');

          if (!providedToken) {
            return new Response('TOKEN不能为空', { status: 400 });
          }

          if (providedToken !== requiredToken.trim()) {
            return new Response('TOKEN错误', { status: 403 });
          }

          if (!env.GH_TOKEN) {
            return new Response(
              '服务器GitHub TOKEN配置错误',
              { status: 500 }
            );
          }

          githubToken = env.GH_TOKEN;
          authTokenSet = true;
          break;
        }
      }
    }

    if (!authTokenSet) {
      const providedToken = url.searchParams.get('token');

      if (env.GH_TOKEN && env.TOKEN) {
        githubToken = providedToken === env.TOKEN
          ? env.GH_TOKEN
          : (providedToken || '');
      } else {
        githubToken =
          providedToken || env.GH_TOKEN || env.TOKEN || '';
      }
    }

    if (!githubToken) {
      return new Response('TOKEN不能为空', { status: 400 });
    }

    headers.set('Authorization', `token ${githubToken}`);

    if (release) {
      return await fetchRelease(release, headers, env);
    }

    let githubRawUrl = 'https://raw.githubusercontent.com';

    if (/https:\/\/raw\.githubusercontent\.com/i.test(url.pathname)) {
      githubRawUrl += url.pathname.split(
        'https://raw.githubusercontent.com'
      )[1];
    } else {
      if (env.GH_NAME) {
        githubRawUrl += '/' + env.GH_NAME;

        if (env.GH_REPO) {
          githubRawUrl += '/' + env.GH_REPO;

          if (env.GH_BRANCH) {
            githubRawUrl += '/' + env.GH_BRANCH;
          }
        }
      }

      githubRawUrl += url.pathname;
    }

    const response = await fetch(githubRawUrl, { headers });

    if (response.ok) {
      return new Response(response.body, {
        status: response.status,
        headers: response.headers,
      });
    }

    return new Response(
      env.ERROR || '无法获取文件，检查路径或TOKEN是否正确。',
      { status: response.status }
    );
  },
};


function parseReleaseTarget(pathname, env) {
  let path = pathname.replace(/^\/+/, '');

  const fullUrlMatch = path.match(
    /^https?:\/\/github\.com\/(.+)$/i
  );

  if (fullUrlMatch) {
    path = fullUrlMatch[1];
  }

  const parts = path.split('/');

  let owner;
  let repo;
  let releasePath;

  if (env.GH_NAME && env.GH_REPO) {
    owner = env.GH_NAME;
    repo = env.GH_REPO;

    if (
      parts[0] === owner &&
      parts[1] === repo
    ) {
      releasePath = parts.slice(2);
    } else {
      releasePath = parts;
    }

  } else if (env.GH_NAME) {
    owner = env.GH_NAME;
    repo = parts[0];
    releasePath = parts.slice(1);

  } else {
    owner = parts[0];
    repo = parts[1];
    releasePath = parts.slice(2);
  }

  if (!owner || !repo || !releasePath) return null;

  if (
    releasePath[0] === 'releases' &&
    releasePath[1] === 'latest' &&
    releasePath[2] === 'download' &&
    releasePath.length >= 4
  ) {
    return {
      owner,
      repo,
      type: 'latest',
      assetName: decodePath(releasePath.slice(3)),
    };
  }

  if (
    releasePath[0] === 'releases' &&
    releasePath[1] === 'download' &&
    releasePath.length >= 4
  ) {
    return {
      owner,
      repo,
      type: 'tag',
      tag: decodeURIComponent(releasePath[2]),
      assetName: decodePath(releasePath.slice(3)),
    };
  }

  return null;
}


function decodePath(parts) {
  return parts.map(part => decodeURIComponent(part)).join('/');
}


async function fetchRelease(release, headers, env) {
  const { owner, repo, type, tag, assetName } = release;

  const apiBase =
    `https://api.github.com/repos/` +
    `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  const releaseUrl = type === 'latest'
    ? `${apiBase}/releases/latest`
    : `${apiBase}/releases/tags/${encodeURIComponent(tag)}`;

  const apiHeaders = new Headers(headers);

  apiHeaders.set('Accept', 'application/vnd.github+json');
  apiHeaders.set('X-GitHub-Api-Version', '2022-11-28');
  apiHeaders.set('User-Agent', 'CF-Workers-Raw');

  try {
    const releaseResponse = await fetch(releaseUrl, {
      method: 'GET',
      headers: apiHeaders,
    });

    if (!releaseResponse.ok) {
      return new Response(
        env.ERROR || '无法获取Release信息，请检查仓库权限、Tag或TOKEN。',
        { status: releaseResponse.status }
      );
    }

    const releaseData = await releaseResponse.json();

    const asset = releaseData.assets?.find(
      item => item.name === assetName
    );

    if (!asset) {
      return new Response(
        env.ERROR || `Release附件不存在：${assetName}`,
        { status: 404 }
      );
    }

    const assetHeaders = new Headers(headers);

    assetHeaders.set('Accept', 'application/octet-stream');
    assetHeaders.set('X-GitHub-Api-Version', '2022-11-28');
    assetHeaders.set('User-Agent', 'CF-Workers-Raw');

    const assetResponse = await fetch(asset.url, {
      method: 'GET',
      headers: assetHeaders,
      redirect: 'follow',
    });

    if (!assetResponse.ok) {
      return new Response(
        env.ERROR || '无法下载Release附件。',
        { status: assetResponse.status }
      );
    }

    const contentType = assetResponse.headers.get('content-type') || '';

    if (contentType.includes('application/json')) {
      return new Response(
        env.ERROR || 'GitHub未返回附件内容，请检查Token权限。',
        { status: 502 }
      );
    }

    const responseHeaders = new Headers(assetResponse.headers);

    responseHeaders.set('Cache-Control', 'private, no-store');
    responseHeaders.set(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(assetName)}`
    );

    return new Response(assetResponse.body, {
      status: assetResponse.status,
      headers: responseHeaders,
    });

  } catch (error) {
    return new Response(
      env.ERROR || `Release请求失败：${error.message}`,
      { status: 502 }
    );
  }
}


async function nginx() {
  const text = `
  <!DOCTYPE html>
  <html>
  <head>
  <title>Welcome to nginx!</title>
  <style>
    body {
      width: 35em;
      margin: 0 auto;
      font-family: Tahoma, Verdana, Arial, sans-serif;
    }
  </style>
  </head>
  <body>
  <h1>Welcome to nginx!</h1>
  <p>If you see this page, the nginx web server is successfully installed and
  working. Further configuration is required.</p>

  <p>For online documentation and support please refer to
  <a href="http://nginx.org/">nginx.org</a>.<br/>
  Commercial support is available at
  <a href="http://nginx.com/">nginx.com</a>.</p>

  <p><em>Thank you for using nginx.</em></p>
  </body>
  </html>
  `;

  return text;
}


async function ADD(envadd) {
  let addtext = envadd
    .replace(/[ |"'\r\n]+/g, ',')
    .replace(/,+/g, ',');

  if (addtext.charAt(0) === ',') {
    addtext = addtext.slice(1);
  }

  if (addtext.charAt(addtext.length - 1) === ',') {
    addtext = addtext.slice(0, -1);
  }

  return addtext.split(',');
}
