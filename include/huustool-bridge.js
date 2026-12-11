// -----------------------------------------------------------------------------------------------------------------------------------------
// huustool-bridge: a bridge's requests over MQTT - the house's huustool protocol, for a bridge in Node.
//
//   <prefix>/request    {"id":"…","op":"…",…its arguments}
//   <prefix>/response   {"id":"…","op":"…","ok":true,"result":{…},"ts":…} or {"id","op","ok":false,"error":"…","ts"}
//
// ping and describe are answered here; every other op by the bridge's own (an async function of the request, returning the result, or
// throwing RequestError with the reason). The policy (requests=all|read|none, all by default) lets every op through, refuses the ops that
// write, or takes none. Each op that writes is logged, with its outcome. This file is copied, byte-identical, into each Node bridge
// (include/huustool-bridge.js); the C bridges have request_linux.h, the Python ones huustool_bridge.py; the master of each is huusmon's.
// -----------------------------------------------------------------------------------------------------------------------------------------

'use strict';

const os = require('os');

const PROTOCOL = 1;
const POLICIES = ['all', 'read', 'none'];
// keys, secrets, tokens, passwords; and what a raw detail can carry that's personal or opens something: PINs (a keypad's codes), users,
// a push channel's id
const SECRET = /key|secret|token|pass(word|wd)?$|credential|^pins?$|^users?$|pubsub/i;

// a request refused, with the reason (the response's error)
class RequestError extends Error {}

// a raw structure with anything secret-looking (keys, tokens, passwords) replaced: for an op that hands back raw data
function redact(value) {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET.test(k) && v !== null && v !== undefined && v !== '' && !(typeof v === 'object' && !Object.keys(v).length) ? '(redacted)' : redact(v)]));
    return value;
}

class Requests {
    // name     the bridge's name (ping's)
    // publish  async (subtopic, payload) - the bridge's own publish, under its topic: "response" is published there
    // ops      {op: {args: 'what it takes', help: 'what it does', write: bool, run: async (request) => result}}
    // policy   all, read (the writes refused) or none (nothing taken)
    // ping     optional: () => object, the bridge's own for ping's answer (its connections: link)
    // refused  optional: (op, error, request) - each refusal, for the bridge to note (an event, say)
    // legacy   optional: (request) => op, for a request without one (the bridge's older form)
    constructor({ name, publish, ops, policy = 'all', ping, refused, legacy, log = console.log, debug = false }) {
        if (!POLICIES.includes(policy)) throw new Error(`requests: one of ${POLICIES.join(', ')} (not '${policy}')`);
        Object.assign(this, { name, publish, ops, policy, ping, refused, legacy, log, debug });
        this.started = Date.now() / 1000;
    }

    get enabled() {
        return this.policy !== 'none';
    }

    describe() {
        const builtins = { ping: { args: '', help: "who and where the bridge is, how long it's been up, its connections" }, describe: { args: '', help: 'these' } };
        return {
            ops: Object.entries({ ...builtins, ...this.ops }).map(([op, spec]) => ({
                op,
                args: spec.args || '',
                help: spec.help || '',
                write: Boolean(spec.write) && this.policy === 'all',
                ...(spec.write && this.policy !== 'all' ? { refused: true } : {}),
            })),
        };
    }

    pinged() {
        const now = Date.now() / 1000;
        return {
            name: this.name,
            host: os.hostname(),
            pid: process.pid,
            started: Math.floor(this.started),
            uptime: Math.floor(now - this.started),
            requests: this.policy,
            protocol: PROTOCOL,
            ...(this.ping ? this.ping() : {}),
        };
    }

    // a request's text, from <prefix>/request: answered on <prefix>/response
    async handle(text) {
        if (!this.enabled) return;
        let request = null,
            op = null,
            spec = null,
            response;
        try {
            try {
                request = JSON.parse(text);
            } catch {
                throw new RequestError('not JSON');
            }
            if (!request || typeof request !== 'object' || Array.isArray(request)) throw new RequestError('not a JSON object');
            op = request.op;
            if (op === undefined && this.legacy) op = this.legacy(request);
            if (typeof op !== 'string' || !op) throw new RequestError('no op (describe lists them)');
            let result;
            if (op === 'ping') result = this.pinged();
            else if (op === 'describe') result = this.describe();
            else {
                spec = Object.hasOwn(this.ops, op) ? this.ops[op] : undefined;
                if (!spec) throw new RequestError(`no op '${op}' (describe lists them)`);
                if (spec.write && this.policy !== 'all') throw new RequestError(`${op} writes, and this bridge takes no writes (requests=${this.policy})`);
                result = await spec.run(request);
            }
            response = { ok: true, result: result ?? {} };
            if (spec?.write || this.debug) this.log(`request: ${String(text).slice(0, 200)}: ok`);
        } catch (e) {
            response = { ok: false, error: e instanceof RequestError ? e.message : `${e?.name || 'Error'}: ${e?.message ?? e}` };
        }
        if (!response.ok) {
            this.log(`request: ${String(text).slice(0, 200)}: refused: ${response.error}`);
            if (this.refused) this.refused(op, response.error, request && typeof request === 'object' ? request : String(text).slice(0, 200));
        }
        const head = {};
        if (request && typeof request === 'object' && 'id' in request) head.id = request.id;
        if (op !== null && op !== undefined) head.op = op;
        await this.publish('response', { ...head, ...response, ts: Math.floor(Date.now() / 1000) });
    }
}

module.exports = { Requests, RequestError, redact, PROTOCOL, POLICIES };
