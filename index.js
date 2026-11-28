import { getStringHash } from '../../../utils.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { SlashCommandNamedArgumentAutoCompleteOption } from '../../../slash-commands/SlashCommandNamedArgumentAutoCompleteOption.js';
import { SlashCommandEnumAutoCompleteOption } from '../../../slash-commands/SlashCommandEnumAutoCompleteOption.js';

// 새 매크로 엔진 쪽 모듈은 1.16에 생겼다. 맨 위에서 import하면 없는 버전에서 확장 전체가 안 뜨므로 따로 불러온다.
async function importOptional(path) {
    try {
        return await import(path);
    } catch (err) {
        console.warn('[SlashKo] 이 실리태번 버전에 없는 모듈이라 건너뜀:', path, err);
        return null;
    }
}
const [MacroAutoComplete, MacroFlags, MacroBrowserModule] = await Promise.all([
    importOptional('../../../autocomplete/EnhancedMacroAutoCompleteOption.js'),
    importOptional('../../../macros/engine/MacroFlags.js'),
    importOptional('../../../macros/engine/MacroBrowser.js'),
]);

// 명령어 출처별 번역 파일. core = 실리태번 기본(내장 확장 포함), 나머지 키는 third-party 확장 폴더 이름.
// 확장이 기본 명령어를 같은 이름으로 덮어쓰는 경우가 있어서(LALib의 /char-get 등) 출처별로 나눈다.
const COMMAND_FILES = {
    core: 'ko/commands-core.json',
    'SillyTavern-LALib': 'ko/commands-lalib.json',
};
const MACRO_FILE = 'ko/macros-core.json';
// 여러 명령어가 똑같이 쓰는 인자·선택지 설명 (영어 원문 → 한글)
const COMMON_FILE = 'ko/common.json';
// 코드에 직접 적힌 화면 문구((optional) 등)와 매크로 플래그·변수 줄임말·연산자 정의
const UI_FILE = 'ko/ui.json';

const base = new URL('.', import.meta.url);
const ctx = SillyTavern.getContext();

const commandDicts = {};
let macroDict = {};
let commonDict = {};
// 번역 전 영어 원문의 해시. 번역 파일의 h와 비교해 업데이트로 바뀐 설명을 찾는다.
const originals = new WeakMap();
const applied = new WeakSet();
const stale = new Set();

async function loadJson(file) {
    try {
        const res = await fetch(new URL(file, base));
        if (res.ok) return await res.json();
    } catch (err) {
        console.warn('[SlashKo] failed to load', file, err);
    }
    return {};
}

function sourceKey(cmd) {
    return cmd.isThirdParty ? cmd.source : 'core';
}

function argKey(arg, index, named) {
    return named ? arg.name : `#${index}`;
}

function eachArg(cmd, fn) {
    (cmd.namedArgumentList ?? []).forEach((arg, i) => fn(arg, argKey(arg, i, true)));
    (cmd.unnamedArgumentList ?? []).forEach((arg, i) => fn(arg, argKey(arg, i, false)));
}

function commandText(cmd) {
    const parts = [cmd.helpString ?? '', cmd.returns ?? ''];
    eachArg(cmd, (arg, key) => {
        parts.push(key, arg.description ?? '');
        for (const e of arg.enumList ?? []) parts.push(e.value, e.description ?? '');
    });
    return JSON.stringify(parts);
}

function macroText(def) {
    const parts = [def.description ?? '', def.returns ?? ''];
    for (const arg of def.unnamedArgDefs ?? []) parts.push(arg.description ?? '');
    return JSON.stringify(parts);
}

function snapshotCommand(cmd) {
    if (!originals.has(cmd)) originals.set(cmd, getStringHash(commandText(cmd)));
}

function snapshotMacro(def) {
    if (!originals.has(def)) originals.set(def, getStringHash(macroText(def)));
}

let snapshotDone = false;
// 여러 명령어가 같은 인자 객체를 함께 쓰므로, 하나라도 번역하기 전에 원문 해시를 전부 떠 둔다.
// (다른 확장이 APP_READY 전에 도움말을 그리면 렌더 훅 쪽이 먼저 불린다)
function snapshotAll() {
    if (snapshotDone) return;
    snapshotDone = true;
    new Set(Object.values(ctx.SlashCommandParser.commands)).forEach(snapshotCommand);
    (ctx.macros?.registry?.getAllMacros() ?? []).forEach(snapshotMacro);
}

function applyCommand(cmd) {
    if (!cmd || applied.has(cmd)) return;
    applied.add(cmd);
    const dict = commandDicts[sourceKey(cmd)];
    if (!dict) return;
    snapshotAll();
    snapshotCommand(cmd);

    const tr = dict[cmd.name] ?? {};
    if (tr.h !== undefined && tr.h !== originals.get(cmd)) stale.add(`/${cmd.name}`);

    if (tr.help) cmd.helpString = tr.help;
    if (tr.returns) cmd.returns = tr.returns;
    eachArg(cmd, (arg, key) => {
        arg.description = tr.args?.[key] ?? commonDict[arg.description] ?? arg.description;
        const enums = tr.enums?.[key] ?? {};
        for (const e of arg.enumList ?? []) {
            e.description = enums[e.value] ?? commonDict[e.description] ?? e.description;
        }
    });
    cmd.helpCache = {};
    cmd.helpDetailsCache = {};
}

function applyMacro(def) {
    if (!def || applied.has(def)) return;
    applied.add(def);
    if (def.source?.isThirdParty) return;
    snapshotAll();
    snapshotMacro(def);

    const tr = macroDict[def.aliasOf ?? def.name];
    if (!tr) return;
    if (tr.h !== undefined && tr.h !== originals.get(def) && !def.aliasOf) stale.add(`{{${def.name}}}`);

    if (tr.desc) def.description = tr.desc;
    if (tr.returns) def.returns = tr.returns;
    (def.unnamedArgDefs ?? []).forEach((arg, i) => {
        if (tr.args?.[i]) arg.description = tr.args[i];
    });
}

function applyAll() {
    snapshotAll();
    new Set(Object.values(ctx.SlashCommandParser.commands)).forEach(applyCommand);
    (ctx.macros?.registry?.getAllMacros() ?? []).forEach(applyMacro);
    if (stale.size) console.info('[SlashKo] 영어 원문이 바뀐 번역:', [...stale].join(' '));
}

// 늦게 등록된 명령어도 처음 그려질 때 번역한다.
// addCommandObject를 감싸면 호출 스택이 바뀌어 명령어 출처(source)가 이 확장으로 잘못 잡히므로 렌더 쪽을 감싼다.
for (const method of ['renderHelpItem', 'renderHelpDetails']) {
    const original = SlashCommand.prototype[method];
    SlashCommand.prototype[method] = function (...args) {
        applyCommand(this);
        return original.apply(this, args);
    };
}

let uiText = {};
let uiPatterns = [];

function translateString(value) {
    const trimmed = value.trim();
    // 매크로 이름은 글자 강조 때문에 한 글자씩 span으로 나뉘어 조각이 아주 많다.
    // ui.json에서 가장 짧은 항목도 3글자라 그보다 짧으면 검사할 필요가 없다.
    if (trimmed.length < 3) return value;
    let out = uiText[trimmed];
    if (out === undefined) {
        const hit = uiPatterns.find(([re]) => re.test(trimmed));
        if (!hit) return value;
        out = trimmed.replace(hit[0], hit[1]);
    }
    return value.match(/^\s*/)[0] + out + value.match(/\s*$/)[0];
}

function translateDom(root) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) {
        const next = translateString(root.nodeValue);
        if (next !== root.nodeValue) root.nodeValue = next;
        return;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const next = translateString(node.nodeValue);
        if (next !== node.nodeValue) node.nodeValue = next;
    }
    const elements = root.querySelectorAll?.('[title], [placeholder]') ?? [];
    for (const el of [root, ...elements]) {
        for (const attr of ['title', 'placeholder']) {
            const value = el.getAttribute?.(attr);
            if (value) el.setAttribute(attr, translateString(value));
        }
    }
}

function wrapRender(cls, methods) {
    for (const method of methods) {
        const original = cls?.prototype?.[method];
        if (typeof original !== 'function') continue;
        cls.prototype[method] = function (...args) {
            const result = original.apply(this, args);
            translateDom(result);
            return result;
        };
    }
}

function applyUi(ui) {
    uiText = ui.text ?? {};
    uiPatterns = (ui.patterns ?? []).map(([source, replacement]) => [new RegExp(source), replacement]);

    for (const [symbol, tr] of Object.entries(ui.flags ?? {})) {
        const def = MacroFlags?.MacroFlagDefinitions?.get(symbol);
        if (def) Object.assign(def, { name: tr.name, description: tr.desc });
    }
    for (const [symbol, tr] of Object.entries(ui.shorthands ?? {})) {
        const def = MacroAutoComplete?.VariableShorthandDefinitions?.get(symbol);
        if (def) Object.assign(def, { name: tr.name, description: tr.desc, operations: tr.operations ?? def.operations });
    }
    for (const [symbol, tr] of Object.entries(ui.operators ?? {})) {
        const def = MacroAutoComplete?.VariableOperatorDefinitions?.get(symbol);
        if (def) Object.assign(def, { name: tr.name, description: tr.desc });
    }

    // 인자 목록의 (optional)은 SlashCommandNamedArgumentAutoCompleteOption이 영어로 직접 붙인다.
    // renderDetails는 명령어 도움말을 그대로 쓰므로 감싸지 않는다.
    wrapRender(SlashCommandNamedArgumentAutoCompleteOption, ['renderItem']);
    for (const name of [
        'EnhancedMacroAutoCompleteOption',
        'MacroFlagAutoCompleteOption',
        'VariableShorthandAutoCompleteOption',
        'VariableNameAutoCompleteOption',
        'VariableOperatorAutoCompleteOption',
        'VariableValueContextAutoCompleteOption',
        'MacroClosingTagAutoCompleteOption',
        'SimpleAutoCompleteOption',
    ]) {
        wrapRender(MacroAutoComplete?.[name], ['renderItem', 'renderDetails']);
    }

    // 입력할 때마다 enumProvider가 새로 만드는 선택지(LALib 식 목록 등)는 등록 데이터에 없어서 그릴 때 바꾼다.
    // 이름은 valueProvider가 있는 안내용 줄만 바꾼다 (골라도 이름이 입력창에 들어가지 않음).
    // data-name은 클릭 선택에 쓰이므로 원래 영어로 되돌린다.
    const enumNames = ui.enumNames ?? {};
    const enumDescs = ui.enumDescs ?? {};
    const renderEnum = SlashCommandEnumAutoCompleteOption.prototype.renderItem;
    SlashCommandEnumAutoCompleteOption.prototype.renderItem = function (...args) {
        const ev = this.enumValue;
        const name = ev?.valueProvider ? enumNames[this.name] : undefined;
        const desc = ev?.description ? enumDescs[ev.description] : undefined;
        if (!name && !desc) return renderEnum.apply(this, args);
        const origName = this.name;
        const origDesc = ev.description;
        if (name) this.name = name;
        if (desc) ev.description = desc;
        try {
            const li = renderEnum.apply(this, args);
            li.setAttribute('data-name', origName);
            return li;
        } finally {
            this.name = origName;
            ev.description = origDesc;
        }
    };

    // /? macros 창: 목록과 상세 패널을 계속 다시 그리므로 그 창 안만 지켜본다.
    // 바꾸는 건 글자(characterData)뿐이라 childList 감시와 되먹임이 생기지 않는다.
    const MacroBrowser = MacroBrowserModule?.MacroBrowser;
    const renderInto = MacroBrowser?.prototype?.renderInto;
    if (typeof renderInto !== 'function') return;
    MacroBrowser.prototype.renderInto = function (...args) {
        const result = renderInto.apply(this, args);
        if (this.dom) {
            translateDom(this.dom);
            new MutationObserver(mutations => {
                for (const m of mutations) m.addedNodes.forEach(translateDom);
            }).observe(this.dom, { childList: true, subtree: true });
        }
        return result;
    };
}

await Promise.all([
    ...Object.entries(COMMAND_FILES).map(async ([key, file]) => { commandDicts[key] = await loadJson(file); }),
    loadJson(MACRO_FILE).then(d => { macroDict = d; }),
    loadJson(COMMON_FILE).then(d => { commonDict = d; }),
    loadJson(UI_FILE).then(applyUi),
]);
ctx.eventSource.on(ctx.eventTypes.APP_READY, applyAll);

/** 번역 작업용: 영어 원문이 바뀐 번역 목록 */
export function staleList() {
    return [...stale];
}

/**
 * 번역 작업용: 아직 번역 안 된 항목의 영어 원문과 해시를 돌려준다.
 * @param {string} source 'core' 또는 third-party 확장 폴더 이름
 */
export function dumpUntranslated(source = 'core') {
    const out = { commands: {}, macros: {} };
    const dict = commandDicts[source] ?? {};
    for (const cmd of new Set(Object.values(ctx.SlashCommandParser.commands))) {
        if (sourceKey(cmd) !== source || dict[cmd.name]) continue;
        const item = { h: originals.get(cmd) ?? getStringHash(commandText(cmd)), src: cmd.source, help: cmd.helpString };
        if (cmd.returns) item.returns = cmd.returns;
        eachArg(cmd, (arg, key) => {
            if (arg.description && !Object.values(commonDict).includes(arg.description)) (item.args ??= {})[key] = arg.description;
            const enums = (arg.enumList ?? []).filter(e => e.description && !Object.values(commonDict).includes(e.description));
            if (enums.length) (item.enums ??= {})[key] = Object.fromEntries(enums.map(e => [e.value, e.description]));
        });
        out.commands[cmd.name] = item;
    }
    if (source === 'core') {
        for (const def of ctx.macros?.registry?.getAllMacros({ excludeAliases: true }) ?? []) {
            if (def.source?.isThirdParty || macroDict[def.name]) continue;
            const item = { h: originals.get(def) ?? getStringHash(macroText(def)), src: def.source?.name, desc: def.description };
            if (def.returns) item.returns = def.returns;
            const args = (def.unnamedArgDefs ?? []).map(a => a.description ?? '');
            if (args.some(Boolean)) item.args = args;
            out.macros[def.name] = item;
        }
    }
    return out;
}
