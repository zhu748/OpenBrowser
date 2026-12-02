'use strict';
const assert = require('assert');
const net = require('net');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const {
  lookupProxyCountry,
  lookupNetworkCountry,
  normalizeIpWhoisAppResult,
  normalizeFreeIpApiResult,
  recordProviderRateLimit,
  isProviderCoolingDown,
  clearProviderCooldowns,
  clearProbeCache,
} = require('../../proxy-forwarder');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}



async function run() {
  console.log('Starting Proxy Multi-Source Probe Selftest...');
  clearProbeCache();

  // The direct cache must store the resolved DTO, not the async risk lookup.
  const proxyFile = require.resolve('../../proxy-forwarder');
  const requireProxy = createRequire(proxyFile);
  const isolated = { exports: {} };
  let directRequests = 0;
  const requestedUrls = new Set();
  vm.runInNewContext(fs.readFileSync(proxyFile, 'utf8'), {
    module: isolated, process, console, Buffer, AbortController, setTimeout, clearTimeout,
    require: name => name === './network/outbound' ? {
      ...requireProxy(name),
      async fetchUrlText(url) {
        directRequests++;
        requestedUrls.add(url);
        if (!url.startsWith('http://ip-api.com/')) throw Error('fixture unavailable');
        return { status: 200, body: JSON.stringify({ status: 'success', query: '203.0.113.10', countryCode: 'CN' }) };
      },
    } : requireProxy(name),
  }, { filename: proxyFile });
  const [fresh, concurrent] = await Promise.all([
    isolated.exports.lookupDirectCountry(), isolated.exports.lookupDirectCountry(),
  ]);
  assert.strictEqual(concurrent.ip, fresh.ip);
  assert.strictEqual(directRequests, requestedUrls.size, 'concurrent callers share one provider lookup');
  const requestCount = directRequests;
  const cached = await isolated.exports.lookupDirectCountry();
  assert.strictEqual(fresh.ip, '203.0.113.10');
  assert.strictEqual(cached.ip, fresh.ip);
  assert.strictEqual(cached.countryCode, fresh.countryCode);
  assert.strictEqual(cached.cached, true);
  assert.strictEqual(directRequests, requestCount);
  assert.ok(!requestedUrls.has('https://my.ippure.com/v1/info'), 'startup geo probes skip the optional risk lookup');

  const ipv4 = '198.51.100.24';
  const ipv6 = '2001:db8::24';
  const ipInfo = (ip, country) => ({
    status: 200,
    body: JSON.stringify({ ip, country, timezone: 'Europe/London' }),
  });
  const trace = { status: 200, body: 'ip=' + ipv6 + '\nloc=DE\n' };
  let cancelled = 0;
  const stallUntilCancelled = signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      cancelled++;
      reject(signal.reason);
    }, { once: true });
  });
  const dualStack = await lookupNetworkCountry(async (url, { signal }) => {
    if (url.includes('/cdn-cgi/trace')) return trace;
    if (url === 'https://ipinfo.io/json') {
      await new Promise(setImmediate);
      return ipInfo(ipv4, 'GB');
    }
    return stallUntilCancelled(signal);
  });
  assert.strictEqual(dualStack.ip, ipv4, 'prefer measured IPv4 even when IPv6 replies first');
  assert.strictEqual(dualStack.countryCode, 'GB', 'geo fields follow the selected address');
  assert.strictEqual(cancelled, 4, 'successful detection cancels outstanding providers');

  const fallback = await lookupNetworkCountry(async (url, { signal }) => {
    if (url.includes('/cdn-cgi/trace')) return trace;
    return stallUntilCancelled(signal);
  });
  assert.strictEqual(fallback.ip, ipv6, 'preserve a usable IPv6 result when IPv4 providers stall');
  assert.strictEqual(cancelled, 9, 'IPv6 fallback also cancels outstanding providers');

  const ipv6Preferred = await lookupNetworkCountry(async url => {
    if (url === 'https://v6.ipinfo.io/json') return ipInfo(ipv6, 'GB');
    if (url === 'https://my.ippure.com/v1/info') {
      return { status: 200, body: JSON.stringify({ ip: ipv6, fraudScore: 12 }) };
    }
    throw Error('fixture unavailable');
  }, { preferredFamily: 6, includeRisk: true });
  assert.strictEqual(ipv6Preferred.ip, ipv6);
  assert.strictEqual(ipv6Preferred.riskIntel.fraudScore, 12, 'manual refresh can query risk for the selected address');
  await assert.rejects(lookupNetworkCountry(async () => ({ status: 200, body: '{}' })), /未返回可用地址/);

  // =========================================================================
  // Test 1: Normalizer shapes and field validation
  // =========================================================================
  {
    const sampleWhois = {
      ip: '104.28.19.45',
      success: true,
      country: 'United States',
      country_code: 'US',
      region: 'California',
      city: 'San Francisco',
      latitude: 37.7749,
      longitude: -122.4194,
      postal: '94107',
      timezone: 'America/Los_Angeles',
      isp: 'Cloudflare, Inc.',
      org: 'Cloudflare',
      asn: 'AS13335',
    };
    const normWhois = normalizeIpWhoisAppResult(sampleWhois);
    assert.strictEqual(normWhois.ip, '104.28.19.45');
    assert.strictEqual(normWhois.countryCode, 'US');
    assert.strictEqual(normWhois.timezone, 'America/Los_Angeles');
    assert.strictEqual(normWhois.city, 'San Francisco');
    assert.strictEqual(normWhois.region, 'California');
    assert.strictEqual(normWhois.latitude, 37.7749);
    assert.strictEqual(normWhois.longitude, -122.4194);
    assert.strictEqual(normWhois.asn, 'AS13335');

    const sampleFree = {
      ipVersion: 4,
      ipAddress: '198.51.100.12',
      countryName: 'Japan',
      countryCode: 'JP',
      regionName: 'Tokyo',
      cityName: 'Chiyoda',
      zipCode: '100-0001',
      timeZone: 'Asia/Tokyo',
      latitude: 35.6895,
      longitude: 139.6917,
    };
    const normFree = normalizeFreeIpApiResult(sampleFree);
    assert.strictEqual(normFree.ip, '198.51.100.12');
    assert.strictEqual(normFree.countryCode, 'JP');
    assert.strictEqual(normFree.timezone, 'Asia/Tokyo');
    assert.strictEqual(normFree.city, 'Chiyoda');
    assert.strictEqual(normFree.region, 'Tokyo');
    assert.strictEqual(normFree.latitude, 35.6895);
    assert.strictEqual(normFree.longitude, 139.6917);

    console.log('  PASS  normalizeIpWhoisAppResult & normalizeFreeIpApiResult shape verified');
  }

  // =========================================================================
  // Test 2: Provider cooldown tracking and rate limit backoff
  // =========================================================================
  {
    clearProviderCooldowns();
    assert.strictEqual(isProviderCoolingDown('ipinfo.io'), false);

    recordProviderRateLimit('ipinfo.io', 50); // 50ms cooldown
    assert.strictEqual(isProviderCoolingDown('ipinfo.io'), true);
    assert.strictEqual(isProviderCoolingDown('ipwhois.app'), false);

    // Wait for cooldown to expire
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(isProviderCoolingDown('ipinfo.io'), false);

    console.log('  PASS  Provider cooldown registration and expiration verified');
  }

  // =========================================================================
  // Test 3: Multi-Provider Fallback when primary encounters 429
  // =========================================================================
  {
    // Spin up mock HTTP upstream proxy that simulates:
    // - ip-api.com returns 429 (rate-limited)
    // - ipinfo.io returns 429 (rate-limited)
    // - ipwho.is returns 500 (transient error)
    // - ipwhois.app returns 200 with rich Geo data (Tokyo, Asia/Tokyo, lat/lon)
    let _ipinfoCount = 0;
    let ipwhoisCount = 0;

    const mockProxy = net.createServer((clientSocket) => {
      clientSocket.once('data', (firstChunk) => {
        const text = firstChunk.toString('latin1');
        if (text.startsWith('CONNECT')) {
          const match = text.match(/CONNECT\s+([^:]+):(\d+)/i);
          const targetHost = match ? match[1] : '';
          if (targetHost.includes('ipinfo.io')) {
            _ipinfoCount++;
            recordProviderRateLimit('ipinfo.io');
          }
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          clientSocket.destroy();
        } else {
          // Plain HTTP forward
          if (text.includes('ip-api.com')) {
            const body = JSON.stringify({ status: 'fail', message: 'rate limited' });
            clientSocket.end(`HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${body}`);
          } else if (text.includes('ipwhois.app')) {
            ipwhoisCount++;
            const body = JSON.stringify({
              ip: '203.0.113.88',
              success: true,
              country: 'Japan',
              country_code: 'JP',
              region: 'Tokyo',
              city: 'Minato',
              postal: '105-0001',
              timezone: 'Asia/Tokyo',
              latitude: 35.6586,
              longitude: 139.7454,
              isp: 'Softbank',
              org: 'Softbank Corp',
              asn: 'AS17676',
            });
            clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${body}`);
          } else {
            clientSocket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
          }
        }
      });
    });

    const proxyPort = await listen(mockProxy);
    const proxyConfig = {
      protocol: 'http',
      host: '127.0.0.1',
      port: proxyPort,
    };

    const result = await lookupProxyCountry(proxyConfig, { force: true, totalTimeoutMs: 6000 });

    assert.strictEqual(result.ip, '203.0.113.88', 'Result IP must match fallback provider');
    assert.strictEqual(result.countryCode, 'JP', 'Country code must match fallback provider');
    assert.strictEqual(result.timezone, 'Asia/Tokyo', 'Timezone must NOT degrade to empty');
    assert.strictEqual(result.city, 'Minato', 'City must be populated from fallback provider');
    assert.strictEqual(result.region, 'Tokyo', 'Region must be populated');
    assert.strictEqual(result.latitude, 35.6586, 'Latitude must be populated');
    assert.strictEqual(result.longitude, 139.7454, 'Longitude must be populated');
    assert.strictEqual(result.asn, 'AS17676', 'ASN must be populated');

    // Confirm that ipinfo.io was marked as cooling down due to 429
    assert.strictEqual(isProviderCoolingDown('ipinfo.io'), true, 'ipinfo.io must enter cooldown after 429');
    assert.strictEqual(ipwhoisCount, 1, 'ipwhois.app fallback provider was successfully reached');

    mockProxy.close();
    console.log('  PASS  Multi-provider sequential fallback preserves full timezone & coordinates on 429');
  }

  console.log('\nPROXY_MULTI_SOURCE_PROBE_SELFTEST_OK all tests passed!');
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
