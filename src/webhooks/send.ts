import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const inside = new BlockList();
for (const [network, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) inside.addSubnet(network, bits, 'ipv4');
for (const [network, bits] of [['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) inside.addSubnet(network, bits, 'ipv6');

/** Addresses inside our own network. `::ffff:10.0.0.1` is 10.0.0.1 in disguise; BlockList sees through that. */
function isInternal(address: string): boolean {
  return inside.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * POSTs to an address that somebody else chose. Without care this is a way to make our server knock on doors that are
 * open to it but not to the person who typed the address: the cloud's metadata service, a database, our own /ops.
 *
 * The address that is checked has to be the address that is called, so the check sits in the DNS lookup of the
 * connection itself. An IP address in the URL never gets there and is checked before. Redirects are not followed.
 */
export async function postOutside(target: string, headers: Record<string, string>, body: string, options: { signal: AbortSignal; allowHosts: ReadonlySet<string> }): Promise<number> {
  const url = new URL(target);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`cannot send to ${url.protocol}`);
  const allowed = options.allowHosts.has(`${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowed && isIP(host) && isInternal(host)) throw new Error(`${host} is an internal address`);

  const lookup: LookupFunction = (hostname, lookupOptions, callback) =>
    dnsLookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0);
      const bad = allowed ? undefined : addresses.find((a) => isInternal(a.address));
      if (bad) return callback(Object.assign(new Error(`${hostname} is an internal address`), { code: 'EINTERNAL' }), '', 0);
      if (lookupOptions.all) callback(null, addresses as never, 0);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });

  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = send(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, lookup, signal: options.signal, agent: false }, (response) => {
      // Only the status matters. Whatever else they send is thrown away unread.
      response.destroy();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end(body);
  });
}
