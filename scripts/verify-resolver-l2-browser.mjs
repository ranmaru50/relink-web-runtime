// Local HTTPS/CORS integration test for the built, public browser entry point.
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

const chromium = process.env.CHROMIUM_BIN || "chromium";
const openssl = process.env.OPENSSL_BIN || "openssl";
const temp = await mkdtemp(join(tmpdir(), "relink-l2-browser-"));
const servers = [];
let browser;
let timer;
const anchorId = "550e8400-e29b-41d4-a716-446655440000";
const fixture = JSON.parse(await readFile(new URL("../tests/fixtures/resolver-l2-appendix-a5.json", import.meta.url), "utf8"));
const wire = v => '{"payload":' + v.payload + ',"signature":' + JSON.stringify(v.signature) + '}';
const statement = wire(fixture.S7);
const signedLocation = JSON.parse(fixture.S7.payload).descriptionLocation;
const recordSet = '{"records":[' + [fixture.R0, fixture.R1, fixture.R2, fixture.R3].map(wire).join(",") + ']}';
const root = JSON.parse(fixture.R0.payload);
const settings = {
  trustAnchorBindings: [{
    anchorId, entityId: root.entityId, initialAlgorithm: root.algorithm, initialPublicKey: root.keys[0].publicKey,
    initialKeyId: root.signerKeyId, initialEpochId: root.epochId, initialStatementFloor: root.statementFloor,
    initialEpochStart: root.issuedAt, minimumRecord: { generation: 0, payloadSha256: createHash("sha256").update(fixture.R0.payload).digest("hex") },
  }],
  maxAuthorityAgeSeconds: 600,
};

async function listen(server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

try {
  const keyPath = join(temp, "key.pem");
  const crtPath = join(temp, "cert.pem");
  execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", crtPath, "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore", windowsHide: true });
  const cert = await readFile(crtPath);
  const tls = { key: await readFile(keyPath), cert };
  const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const bundle = await readFile(new URL("../dist/relink-web-runtime.js", import.meta.url));
  const accessed = [];
  let unexpected = 0;
  const unsafePort = await listen(createHttpServer((_req, res) => { unexpected++; res.writeHead(404).end(); }));
  const resolver = createServer(tls, (req, res) => {
    accessed.push({ url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization, referer: req.headers.referer });
    const [pathname, query] = req.url.split("?");
    const [, lane, anchor, endpoint] = pathname.split("/");
    const headers = { "Content-Type": "application/json" };
    if (lane !== "denied") {
      headers["Access-Control-Allow-Origin"] = "*";
      headers["Access-Control-Expose-Headers"] = "Location";
    }
    if (anchor !== anchorId) {
      unexpected++;
      return res.writeHead(404, headers).end();
    }
    if (lane === "downgrade") return res.writeHead(303, { ...headers, Location: "http://127.0.0.1:" + unsafePort + "/unexpected" }).end();
    if (endpoint === "authority") return res.writeHead(200, headers).end(recordSet);
    if (query === "l=2") return res.writeHead(200, headers).end(statement);
    return res.writeHead(303, { ...headers, Location: "/not-followed" }).end();
  });
  const resolverPort = await listen(resolver);
  const base = "https://127.0.0.1:" + resolverPort;
  let deliver;
  const report = new Promise(resolve => { deliver = resolve; });
  const app = createServer(tls, (req, res) => {
    if (req.url === "/runtime.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(bundle);
    if (req.url === "/report" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        res.writeHead(204).end();
        deliver(JSON.parse(body));
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "test-cookie=must-not-be-sent; Secure; SameSite=Strict" }).end(
      '<!doctype html><script type="module">\n' +
      'import { ResolverL2Verifier } from "/runtime.js";\n' +
      'const opts=' + JSON.stringify(settings) + ';const resolverService=' + JSON.stringify(base + "/cors") + ';' +
      'const req={resolverService,anchorId:' + JSON.stringify(anchorId) + ',verificationMode:"statement-only"};' +
      'const requestUrl=resolverService+"/"+req.anchorId;' +
      'const signedLocation=' + JSON.stringify(signedLocation) + ';' +
      'const report=async (x)=>fetch("/report",{method:"POST",body:JSON.stringify(x)});' +
      'try{' +
      'const verifier=new ResolverL2Verifier({...opts,now:()=>1769998400});' +
      'const raw=await fetch(requestUrl,{mode:"cors",redirect:"manual",credentials:"omit",referrerPolicy:"no-referrer"});' +
      'const out={type:raw.type,status:raw.status,location:raw.headers.get("Location")};' +
      'out.statement=await verifier.verify(req);' +
      'const bound={...req,verificationMode:"l1-bound"};' +
      'out.opaque=await verifier.verify(bound);' +
      'out.match=await verifier.verify({...bound,l1Observation:{requestUrl,status:303,location:signedLocation}});' +
      'out.mismatch=await verifier.verify({...bound,l1Observation:{requestUrl,status:303,location:signedLocation.toUpperCase()}});' +
      'out.cors=await verifier.verify({...req,resolverService:' + JSON.stringify(base + "/denied") + '});' +
      'out.downgrade=await verifier.verify({...req,resolverService:' + JSON.stringify(base + "/downgrade") + '});' +
      'await report(out);' +
      '}catch(e){await report({error:String(e)});}' +
      '</script>',
    );
  });
  const appPort = await listen(app);
  browser = spawn(chromium, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--disable-sync", "--no-proxy-server", "--ignore-certificate-errors-spki-list=" + spki,
    "--user-data-dir=" + join(temp, "profile"), "https://127.0.0.1:" + appPort,
  ], { stdio: "ignore", windowsHide: true });
  const result = await Promise.race([
    report,
    once(browser, "exit").then(([code]) => { throw new Error("Chromium exited before reporting (" + code + ")"); }),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Chromium L2 test timed out")), 30000); }),
  ]);
  assert.equal(result.error, undefined);
  assert.deepEqual([result.type, result.status, result.location], ["opaqueredirect", 0, null]);
  assert.equal(result.statement.verdict, "VERIFIED");
  assert.deepEqual([result.opaque.verdict, result.opaque.phase, result.opaque.verificationMode], ["UNVERIFIED", 11, "l1-bound"]);
  assert.deepEqual([result.match.verdict, result.match.verificationMode], ["VERIFIED", "l1-bound"]);
  assert.deepEqual([result.mismatch.verdict, result.mismatch.phase], ["MISMATCH", 11]);
  assert.deepEqual([result.cors.verdict, result.cors.transport.reason], ["UNVERIFIED", "network"]);
  assert.deepEqual([result.downgrade.verdict, result.downgrade.transport.reason], ["UNVERIFIED", "opaque"]);
  assert.ok(accessed.some(x => x.url.endsWith("/authority")));
  assert.ok(accessed.every(x => !x.cookie && !x.auth && !x.referer));
  assert.equal(unexpected, 0);
  console.log("Browser L2 verification passed: HTTPS, Ed25519, CORS, opaque 303, explicit L1 evidence, no redirect follow.");
} finally {
  clearTimeout(timer);
  if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
    const closed = once(browser, "exit");
    browser.kill();
    await closed;
  }
  await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })));
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}
