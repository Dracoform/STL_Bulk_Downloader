const { StringDecoder } = require("node:string_decoder");
const { credentialValues } = require("./mmf-metadata");
const MAX_LINE = 64 * 1024;

function redactWorkflowLine(line, secrets) {
    let output = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    for (const secret of secrets) {
        output = output.split(secret).join("[redacted]");
    }
    return output.replace(/https?:\/\/[^\s"<>]+/gi, "[URL redacted]")
        .replace(/\b((?:set-)?cookie|(?:proxy-)?authorization|x-publishable-api-key)\s*[:=].*$/i, "$1: [redacted]");
}

function createWorkflowLogFilter(credentials, emit) {
    const secrets = credentialValues(typeof credentials === "string" ? { cookie: credentials } : credentials || {});
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let dropped = false;

    function consume(text) {
        const lines = text.split("\n");
        for (const [index, section] of lines.entries()) {
            if (!dropped) {
                if (pending.length + section.length > MAX_LINE) {
                    pending = "";
                    dropped = true;
                } else {
                    pending += section;
                }
            }
            if (index < lines.length - 1) {
                emit(dropped ? "[oversized diagnostic omitted]\n" : `${redactWorkflowLine(pending, secrets)}\n`);
                pending = "";
                dropped = false;
            }
        }
    }

    return {
        push(chunk) { consume(decoder.write(chunk)); },
        end() {
            consume(decoder.end());
            if (pending || dropped) consume("\n");
        }
    };
}

module.exports = { createWorkflowLogFilter };
