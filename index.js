/**
 * NPM Static Site Manager
 *
 * 自動監聽 www 目錄，透過 Nginx Proxy Manager API 設定靜態網站託管
 * 讓 Nginx 直接處理靜態檔案，而非透過 Express
 *
 * 環境變數：
 *   NPM_API_URL  - NPM API 位址 (預設: http://localhost:81)
 *   NPM_USER     - NPM 登入帳號 (預設: admin@example.com)
 *   NPM_PASSWORD - NPM 登入密碼 (預設: changeme)
 *   WWW_DIR      - 靜態檔案目錄 (預設: ./www)
 */

const fs = require('fs');
const path = require('path');

// 設定
const config = {
  npmApiUrl: process.env.NPM_API_URL || 'http://localhost:81',
  npmUser: process.env.NPM_USER || 'admin@example.com',
  npmPassword: process.env.NPM_PASSWORD || 'changeme',
  wwwDir: process.env.WWW_DIR || './www',
};

let token = null;
let debounceTimer = null;

/**
 * 登入 NPM 取得 API Token
 */
async function login() {
  try {
    const response = await fetch(`${config.npmApiUrl}/api/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identity: config.npmUser,
        secret: config.npmPassword,
      }),
    });

    if (!response.ok) {
      throw new Error(`登入失敗: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    token = data.token;
    console.log('✓ NPM API 登入成功');
    return token;
  } catch (error) {
    console.error('✗ NPM API 登入失敗:', error.message);
    throw error;
  }
}

/**
 * 取得所有 Proxy Hosts
 */
async function getProxyHosts() {
  const response = await fetch(`${config.npmApiUrl}/api/nginx/proxy-hosts`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    if (response.status === 401) {
      await login();
      return getProxyHosts();
    }
    throw new Error(`取得 Proxy Hosts 失敗: ${response.status}`);
  }

  return response.json();
}

/**
 * 更新 Proxy Host 的 Advanced Config
 */
async function updateProxyHost(id, advancedConfig) {
  const response = await fetch(`${config.npmApiUrl}/api/nginx/proxy-hosts/${id}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ advanced_config: advancedConfig }),
  });

  if (!response.ok) {
    if (response.status === 401) {
      await login();
      return updateProxyHost(id, advancedConfig);
    }
    const errorText = await response.text();
    throw new Error(`更新失敗: ${response.status} - ${errorText}`);
  }

  return response.json();
}

/**
 * 取得 Proxy Host 完整資料（用於 PUT 請求）
 */
async function getProxyHost(id) {
  const response = await fetch(`${config.npmApiUrl}/api/nginx/proxy-hosts/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    throw new Error(`取得 Proxy Host 失敗: ${response.status}`);
  }

  return response.json();
}

/**
 * 更新 Proxy Host（保留原有設定，只更新 advanced_config）
 */
async function updateProxyHostAdvancedConfig(id, advancedConfig) {
  // 先取得完整資料
  const host = await getProxyHost(id);

  // 準備更新資料（移除不能提交的欄位）
  const updateData = {
    domain_names: host.domain_names,
    forward_scheme: host.forward_scheme,
    forward_host: host.forward_host,
    forward_port: host.forward_port,
    certificate_id: host.certificate_id || 0,
    ssl_forced: host.ssl_forced || false,
    hsts_enabled: host.hsts_enabled || false,
    hsts_subdomains: host.hsts_subdomains || false,
    http2_support: host.http2_support || false,
    block_exploits: host.block_exploits || false,
    caching_enabled: host.caching_enabled || false,
    allow_websocket_upgrade: host.allow_websocket_upgrade || false,
    access_list_id: host.access_list_id || 0,
    advanced_config: advancedConfig,
    locations: host.locations || [],
    meta: host.meta || {},
  };

  const response = await fetch(`${config.npmApiUrl}/api/nginx/proxy-hosts/${id}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(updateData),
  });

  if (!response.ok) {
    if (response.status === 401) {
      await login();
      return updateProxyHostAdvancedConfig(id, advancedConfig);
    }
    const errorText = await response.text();
    throw new Error(`更新失敗: ${response.status} - ${errorText}`);
  }

  return response.json();
}

/**
 * 產生靜態網站的 Nginx 配置
 */
function generateStaticConfig(sitePath) {
  return `location / {
    root ${sitePath};
    index index.html index.htm;
    try_files $uri $uri/ /index.html;
}`;
}

/**
 * 掃描 www 目錄，取得所有站點
 */
function scanWwwDirectory() {
  const wwwPath = path.resolve(config.wwwDir);

  if (!fs.existsSync(wwwPath)) {
    console.log(`⚠ www 目錄不存在: ${wwwPath}`);
    return [];
  }

  return fs.readdirSync(wwwPath, { withFileTypes: true })
    .filter(dirent => dirent.isDirectory())
    .map(dirent => ({
      name: dirent.name,
      localPath: path.join(wwwPath, dirent.name),
      containerPath: `/data/www/${dirent.name}`,
    }));
}

/**
 * 主邏輯：同步 www 目錄與 NPM Proxy Hosts
 */
async function main() {
  console.log('\n' + '='.repeat(50));
  console.log('開始同步靜態網站配置...', new Date().toLocaleString());
  console.log('='.repeat(50));

  try {
    // 確保已登入
    if (!token) {
      await login();
    }

    // 掃描 www 目錄
    const sites = scanWwwDirectory();
    console.log(`\n找到 ${sites.length} 個站點目錄:`);
    sites.forEach(site => console.log(`  - ${site.name}`));

    // 取得所有 Proxy Hosts
    const proxyHosts = await getProxyHosts();
    console.log(`\nNPM 中有 ${proxyHosts.length} 個 Proxy Hosts`);

    // 比對並更新
    const results = [];
    for (const host of proxyHosts) {
      const domainName = host.domain_names[0];
      const site = sites.find(s => s.name === domainName);

      if (site) {
        const newConfig = generateStaticConfig(site.containerPath);
        const currentConfig = host.advanced_config || '';

        if (currentConfig.trim() !== newConfig.trim()) {
          try {
            await updateProxyHostAdvancedConfig(host.id, newConfig);
            results.push({
              domain: domainName,
              status: '✓ 已更新',
              path: site.containerPath,
            });
            console.log(`✓ 更新 ${domainName} -> ${site.containerPath}`);
          } catch (error) {
            results.push({
              domain: domainName,
              status: '✗ 更新失敗',
              error: error.message,
            });
            console.error(`✗ 更新 ${domainName} 失敗:`, error.message);
          }
        } else {
          results.push({
            domain: domainName,
            status: '- 無需更新',
            path: site.containerPath,
          });
          console.log(`- ${domainName} 配置已是最新`);
        }
      } else {
        results.push({
          domain: domainName,
          status: '⚠ 無對應目錄',
          note: `www/${domainName} 不存在`,
        });
      }
    }

    // 檢查有目錄但沒有 Proxy Host 的站點
    for (const site of sites) {
      const hasHost = proxyHosts.some(h => h.domain_names.includes(site.name));
      if (!hasHost) {
        console.log(`⚠ ${site.name} 有目錄但無對應的 Proxy Host`);
      }
    }

    console.log('\n同步完成！');
    console.table(results);

  } catch (error) {
    console.error('同步失敗:', error.message);
  }
}

/**
 * 監聽 www 目錄變化
 */
function watchWwwDirectory() {
  const wwwPath = path.resolve(config.wwwDir);

  // 確保目錄存在
  if (!fs.existsSync(wwwPath)) {
    fs.mkdirSync(wwwPath, { recursive: true });
    console.log(`建立 www 目錄: ${wwwPath}`);
  }

  console.log(`監聽目錄: ${wwwPath}`);

  fs.watch(wwwPath, { recursive: true }, (eventType, filename) => {
    console.log(`偵測到變化: ${eventType} - ${filename}`);

    // 防抖處理
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      main();
    }, 3000);
  });
}

/**
 * 啟動
 */
async function start() {
  console.log('NPM Static Site Manager 啟動中...');
  console.log('設定:', {
    npmApiUrl: config.npmApiUrl,
    npmUser: config.npmUser,
    wwwDir: config.wwwDir,
  });

  // 等待 NPM 啟動
  let retries = 0;
  const maxRetries = 10;

  while (retries < maxRetries) {
    try {
      await login();
      break;
    } catch (error) {
      retries++;
      if (retries >= maxRetries) {
        console.error(`無法連接 NPM API，已重試 ${maxRetries} 次`);
        process.exit(1);
      }
      console.log(`等待 NPM 啟動... (${retries}/${maxRetries})`);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }

  // 執行一次同步
  await main();

  // 開始監聽
  watchWwwDirectory();

  console.log('\n服務運行中，等待目錄變化...');
}

start();
