/*:
 * @target MZ
 * @plugindesc Display fix for translated Ochisakyu! (word-wrap, pagination, label fit, block wrap).
 * @author Antigravity
 *
 * @param dialogueWrap
 * @text Dialogue Word Wrap
 * @desc Wrap overflowing lines in Window_Message at normal font size.
 * @type boolean
 * @default true
 *
 * @param dialoguePagination
 * @text Dialogue Pagination
 * @desc Paginate wrapped dialogue cleanly at visible height, preserving styles across pages.
 * @type boolean
 * @default true
 *
 * @param widowProtection
 * @text Widow Protection
 * @desc Avoid ending a wrapped paragraph on a single short word (<= 8 chars).
 * @type boolean
 * @default true
 *
 * @param reflowExplicitNewlines
 * @text Reflow Explicit Newlines
 * @desc How to handle explicit \n in dialogue: off, overflowOnly, sentence, or all.
 * @type select
 * @option off
 * @option overflowOnly
 * @option sentence
 * @option all
 * @default overflowOnly
 *
 * @param rightMargin
 * @text Dialogue Right Margin
 * @desc Safety margin (px) on the right edge of Window_Message for outline/overhang.
 * @type number
 * @min 0
 * @max 64
 * @default 4
 *
 * @param labelFit
 * @text Single-Line Label Fit
 * @desc Fit overflowing single-line drawText labels (compress <= 25%, then reduce font).
 * @type boolean
 * @default true
 *
 * @param minLabelScale
 * @text Min Horizontal Scale
 * @desc Minimum horizontal compression ratio before reducing font size (e.g. 0.75 = 25% max).
 * @type number
 * @decimals 2
 * @min 0.50
 * @max 1.00
 * @default 0.75
 *
 * @param minFontRatio
 * @text Min Font Size Ratio
 * @desc Minimum font size ratio for UI labels and help blocks (e.g. 0.60).
 * @type number
 * @decimals 2
 * @min 0.40
 * @max 1.00
 * @default 0.60
 *
 * @param helpBlockWrap
 * @text Help Block Wrap
 * @desc Wrap and fit overflowing drawTextEx text in Window_Help.
 * @type boolean
 * @default true
 *
 * @help OchisakyuDisplayFix.js
 * Load this plugin LAST in Plugin Manager.
 * Preserves dialogue font size, wraps overflowing dialogue lines cleanly with
 * grapheme awareness, preserves color/size/fast-forward across continuation pages,
 * fits overflowing UI labels without 2x squash, and leaves already-fitting text untouched.
 */

(function() {
    "use strict";

    var PLUGIN_NAME = "OchisakyuDisplayFix";
    var rawParams = PluginManager.parameters(PLUGIN_NAME) || {};

    function paramBool(name, def) {
        if (rawParams[name] === undefined || rawParams[name] === "") return def;
        return String(rawParams[name]).toLowerCase() === "true";
    }
    function paramNum(name, def) {
        if (rawParams[name] === undefined || rawParams[name] === "") return def;
        var v = Number(rawParams[name]);
        return isNaN(v) ? def : v;
    }
    function paramStr(name, def) {
        if (rawParams[name] === undefined || rawParams[name] === "") return def;
        return String(rawParams[name]);
    }

    var CFG = {
        dialogueWrap: paramBool("dialogueWrap", true),
        dialoguePagination: paramBool("dialoguePagination", true),
        widowProtection: paramBool("widowProtection", true),
        reflowExplicitNewlines: paramStr("reflowExplicitNewlines", "overflowOnly"),
        rightMargin: paramNum("rightMargin", 4),
        labelFit: paramBool("labelFit", true),
        minLabelScale: paramNum("minLabelScale", 0.75),
        minFontRatio: paramNum("minFontRatio", 0.60),
        helpBlockWrap: paramBool("helpBlockWrap", true)
    };

    // Adjustment trace log (for QA verification)
    window.__DF_LOG = [];
    function logAdjustment(entry) {
        if (window.__DF_LOG.length < 5000) {
            window.__DF_LOG.push(entry);
        }
    }

    // -------------------------------------------------------------------------
    // Private measurement canvas (Section 7) - Chromium 85 compatible
    // -------------------------------------------------------------------------
    var measureCanvas = document.createElement("canvas");
    var measureCtx = measureCanvas.getContext("2d");
    var widthCache = Object.create(null);
    var widthCacheSize = 0;

    function fontsReady() {
        return !document.fonts || document.fonts.status === "loaded";
    }

    function makeFontString(face, size, bold, italic) {
        return (italic ? "Italic " : "") + (bold ? "Bold " : "") + size + "px " + (face || "sans-serif");
    }

    function measureStr(str, face, size, bold, italic) {
        if (!str) return 0;
        var fontStr = makeFontString(face, size, bold, italic);
        var canCache = fontsReady();
        var cacheKey = canCache ? (fontStr + "\x00" + str) : null;
        if (cacheKey && widthCache[cacheKey] !== undefined) {
            return widthCache[cacheKey];
        }
        measureCtx.font = fontStr;
        var w = measureCtx.measureText(str).width;
        if (canCache) {
            if (widthCacheSize > 20000) {
                widthCache = Object.create(null);
                widthCacheSize = 0;
            }
            widthCache[cacheKey] = w;
            widthCacheSize++;
        }
        return w;
    }

    // -------------------------------------------------------------------------
    // Grapheme cluster splitter (Chromium 85: no Intl.Segmenter)
    // Handles surrogate pairs, combining marks (\p{M}), variation selectors, ZWJ
    // -------------------------------------------------------------------------
    var RE_COMBINING = /\p{M}/u;
    function splitGraphemes(str) {
        var clusters = [];
        var i = 0;
        var len = str.length;
        while (i < len) {
            var start = i;
            var cp = str.codePointAt(i);
            i += cp > 0xFFFF ? 2 : 1;
            while (i < len) {
                var nextCp = str.codePointAt(i);
                var nextCh = String.fromCodePoint(nextCp);
                if (nextCp === 0xFE0E || nextCp === 0xFE0F || RE_COMBINING.test(nextCh)) {
                    i += nextCp > 0xFFFF ? 2 : 1;
                    continue;
                }
                if (nextCp === 0x200D && i + 1 < len) {
                    // ZWJ joins with following code point
                    i += 1;
                    var afterCp = str.codePointAt(i);
                    i += afterCp > 0xFFFF ? 2 : 1;
                    continue;
                }
                break;
            }
            clusters.push(str.slice(start, i));
        }
        return clusters;
    }

    function isCjkChar(ch) {
        var cp = ch.codePointAt(0);
        return (cp >= 0x3040 && cp <= 0x30FF) || (cp >= 0x3400 && cp <= 0x9FFF) || (cp >= 0xFF01 && cp <= 0xFF60);
    }

    var NO_START_CJK = "、。，．・：；？！゛゜´｀¨＾￣＿ヽヾゝゞ〃仝々〆〇ー―‐／＼～∥｜…‥’”）〕］｝〉》」』】°′″℃";
    var NO_END_CJK = "‘“（〔［｛〈《「『【";

    // -------------------------------------------------------------------------
    // Tokenize converted text (with \x1b escape codes) into tokens
    // -------------------------------------------------------------------------
    function tokenizeLine(line) {
        var tokens = [];
        var i = 0;
        var len = line.length;
        while (i < len) {
            if (line[i] === "\x1b") {
                var rest = line.slice(i + 1);
                var m = /^([A-Za-z]+|\{|\}|\.|\||\!|\>|\<|\^|\$)/.exec(rest);
                if (m) {
                    var code = m[1].toUpperCase();
                    var raw = "\x1b" + m[1];
                    var adv = 1 + m[1].length;
                    var param = null;
                    if (line[i + adv] === "[") {
                        var closeIdx = line.indexOf("]", i + adv);
                        if (closeIdx >= 0) {
                            param = line.slice(i + adv + 1, closeIdx);
                            raw = line.slice(i, closeIdx + 1);
                            adv = closeIdx + 1 - i;
                        }
                    }
                    tokens.push({ type: "esc", code: code, param: param, raw: raw });
                    i += adv;
                    continue;
                }
                tokens.push({ type: "esc", code: "", param: null, raw: "\x1b" });
                i++;
                continue;
            }
            var j = i;
            while (j < len && line[j] !== "\x1b") j++;
            var seg = line.slice(i, j);
            var gs = splitGraphemes(seg);
            for (var g = 0; g < gs.length; g++) {
                tokens.push({ type: "ch", raw: gs[g] });
            }
            i = j;
        }
        return tokens;
    }

    function iconAdvance() {
        return (ImageManager.iconWidth || 32) + 4;
    }

    // Measure a token sequence given initial font state; returns { width, fontSize }
    function measureTokens(tokens, face, initSize, bold, italic) {
        var size = initSize;
        var totalSum = 0;
        var run = "";
        var totalWhole = 0;

        function flushRun() {
            if (!run) return;
            var whole = measureStr(run, face, size, bold, italic);
            totalWhole += whole;
            run = "";
        }

        for (var i = 0; i < tokens.length; i++) {
            var tk = tokens[i];
            if (tk.type === "esc") {
                if (tk.code === "{") {
                    flushRun();
                    if (size <= 96) size += 12;
                } else if (tk.code === "}") {
                    flushRun();
                    if (size >= 24) size -= 12;
                } else if (tk.code === "I") {
                    flushRun();
                    var iw = iconAdvance();
                    totalSum += iw;
                    totalWhole += iw;
                }
            } else {
                totalSum += measureStr(tk.raw, face, size, bold, italic);
                run += tk.raw;
            }
        }
        flushRun();
        return { width: Math.max(totalSum, totalWhole), fontSize: size };
    }

    function tokensToText(tokens) {
        var s = "";
        for (var i = 0; i < tokens.length; i++) s += tokens[i].raw;
        return s;
    }

    function visibleCharCount(tokens) {
        var n = 0;
        for (var i = 0; i < tokens.length; i++) {
            if (tokens[i].type === "ch") n++;
        }
        return n;
    }

    function trimTrailingSpaces(tokens) {
        var end = tokens.length;
        while (end > 0 && tokens[end - 1].type === "ch" && tokens[end - 1].raw === " ") {
            end--;
        }
        return tokens.slice(0, end);
    }

    function trimLeadingSpaces(tokens) {
        var start = 0;
        while (start < tokens.length && tokens[start].type === "ch" && tokens[start].raw === " ") {
            start++;
        }
        return tokens.slice(start);
    }

    // Determine if we can break right AFTER tokens[idx]
    function isBreakAfter(tokens, idx) {
        if (idx < 0 || idx >= tokens.length - 1) return false;
        var cur = tokens[idx];
        var next = tokens[idx + 1];
        if (cur.type === "ch" && cur.raw === " ") return true;
        if (cur.type === "esc" && cur.code === "I" && next.type === "ch" && next.raw !== " ") return true;
        if (cur.type === "ch" && next.type === "ch") {
            // Hyphen between letters
            if (cur.raw === "-" && idx > 0 && tokens[idx - 1].type === "ch" && /[A-Za-z]/.test(tokens[idx - 1].raw) && /[A-Za-z]/.test(next.raw)) {
                return true;
            }
            // Ellipsis followed by letter
            if (cur.raw === "…" && /[A-Za-z]/.test(next.raw)) return true;
            if (cur.raw === "." && idx >= 2 && tokens[idx - 1].raw === "." && tokens[idx - 2].raw === "." && /[A-Za-z]/.test(next.raw)) {
                return true;
            }
            // CJK kinsoku
            if (isCjkChar(cur.raw) || isCjkChar(next.raw)) {
                if (NO_END_CJK.indexOf(cur.raw) < 0 && NO_START_CJK.indexOf(next.raw) < 0) {
                    return true;
                }
            }
        }
        return false;
    }

    // Wrap a single paragraph (no \n inside) to maxWidth
    function wrapParagraph(line, maxWidth, face, initSize, bold, italic, widowProtect) {
        var tokens = tokenizeLine(line);
        if (tokens.length === 0) return { lines: [""], wrapped: false, endSize: initSize };

        // Guard: if zone is narrower than 3 chars, don't wrap
        var minZone = measureStr("AAA", face, initSize, bold, italic);
        if (maxWidth < minZone) {
            return { lines: [line], wrapped: false, endSize: initSize };
        }

        var fullM = measureTokens(tokens, face, initSize, bold, italic);
        if (fullM.width <= maxWidth) {
            return { lines: [line], wrapped: false, endSize: fullM.fontSize };
        }

        var outLines = [];
        var remaining = tokens;
        var curSize = initSize;
        var guard = 0;

        while (remaining.length > 0 && guard++ < 500) {
            var remM = measureTokens(remaining, face, curSize, bold, italic);
            if (remM.width <= maxWidth) {
                outLines.push(remaining);
                curSize = remM.fontSize;
                break;
            }

            // Find furthest index that fits within maxWidth
            var fitIdx = -1;
            var bestBreak = -1;
            var simSize = curSize;
            var accSum = 0;
            var run = "";
            var accWhole = 0;

            for (var i = 0; i < remaining.length; i++) {
                var tk = remaining[i];
                if (tk.type === "esc") {
                    if (tk.code === "{") {
                        if (run) { accWhole += measureStr(run, face, simSize, bold, italic); run = ""; }
                        if (simSize <= 96) simSize += 12;
                    } else if (tk.code === "}") {
                        if (run) { accWhole += measureStr(run, face, simSize, bold, italic); run = ""; }
                        if (simSize >= 24) simSize -= 12;
                    } else if (tk.code === "I") {
                        if (run) { accWhole += measureStr(run, face, simSize, bold, italic); run = ""; }
                        var iw = iconAdvance();
                        accSum += iw;
                        accWhole += iw;
                    }
                } else {
                    accSum += measureStr(tk.raw, face, simSize, bold, italic);
                    run += tk.raw;
                }
                var curW = Math.max(accSum, accWhole + (run ? measureStr(run, face, simSize, bold, italic) : 0));
                if (curW <= maxWidth) {
                    fitIdx = i;
                    if (isBreakAfter(remaining, i)) {
                        bestBreak = i;
                    }
                } else {
                    break;
                }
            }

            var cutIdx = bestBreak >= 0 ? bestBreak : fitIdx;
            if (cutIdx < 0) cutIdx = 0; // force at least 1 grapheme/token

            var head = trimTrailingSpaces(remaining.slice(0, cutIdx + 1));
            var tail = trimLeadingSpaces(remaining.slice(cutIdx + 1));
            if (head.length === 0) {
                head = remaining.slice(0, cutIdx + 1);
            }
            curSize = measureTokens(head, face, curSize, bold, italic).fontSize;
            outLines.push(head);
            remaining = tail;
        }

        // Widow protection (Section 4): if wrapped and last line <= 8 visible chars, pull last word from prev line
        if (widowProtect && outLines.length >= 2) {
            var last = outLines[outLines.length - 1];
            var prev = outLines[outLines.length - 2];
            if (visibleCharCount(last) > 0 && visibleCharCount(last) <= 8) {
                // Find last space in prev
                var lastSp = -1;
                for (var s = prev.length - 1; s >= 0; s--) {
                    if (prev[s].type === "ch" && prev[s].raw === " ") {
                        lastSp = s;
                        break;
                    }
                }
                if (lastSp > 0) {
                    var newPrev = trimTrailingSpaces(prev.slice(0, lastSp));
                    var moved = prev.slice(lastSp + 1);
                    if (newPrev.length > 0 && moved.length > 0) {
                        var newLast = moved.concat([{ type: "ch", raw: " " }], last);
                        var newLastW = measureTokens(newLast, face, initSize, bold, italic).width;
                        if (newLastW <= maxWidth) {
                            outLines[outLines.length - 2] = newPrev;
                            outLines[outLines.length - 1] = newLast;
                        }
                    }
                }
            }
        }

        return {
            lines: outLines.map(tokensToText),
            wrapped: outLines.length > 1,
            endSize: curSize
        };
    }

    function endsSentence(line) {
        var s = line.replace(/\x1b[A-Za-z]+(?:\[[^\]]*\])?/g, "").trim();
        if (!s) return true;
        s = s.replace(/[♥♡"'”’\)\]]+$/g, "");
        return /[.!?…—]$/.test(s);
    }

    function startsWithAlignOrEmpty(line) {
        if (!line || !line.trim()) return true;
        if (/^\x1b(?:PX|PY|LW|AL|AR|AC)/i.test(line)) return true;
        return false;
    }

    function hasPositioningCodes(text) {
        return /\x1b(?:PX|PY|LW)\[/i.test(text);
    }

    function wrapFullText(text, maxWidth, face, initSize, bold, italic, reflowMode, widowProtect) {
        if (!text || hasPositioningCodes(text)) {
            return { text: text, autoBreakIndices: Object.create(null), wrappedAny: false };
        }

        var rawLines = text.split("\n");
        var mergedLines = [];

        if (reflowMode === "all" || reflowMode === "sentence") {
            var buf = "";
            for (var i = 0; i < rawLines.length; i++) {
                var cur = rawLines[i];
                if (i === 0) {
                    buf = cur;
                    continue;
                }
                var canJoin = !startsWithAlignOrEmpty(cur) && buf.trim().length > 0;
                if (canJoin && reflowMode === "sentence" && endsSentence(buf)) {
                    canJoin = false;
                }
                if (canJoin) {
                    buf = buf.replace(/\s+$/, "") + " " + cur.replace(/^\s+/, "");
                } else {
                    mergedLines.push(buf);
                    buf = cur;
                }
            }
            mergedLines.push(buf);
        } else {
            mergedLines = rawLines;
        }

        var finalLines = [];
        var isAutoBreakAfter = []; // true if the \n after finalLines[k] was inserted by us
        var curSize = initSize;
        var wrappedAny = false;

        var idx = 0;
        while (idx < mergedLines.length) {
            var para = mergedLines[idx];
            var res = wrapParagraph(para, maxWidth, face, curSize, bold, italic, widowProtect);

            // overflowOnly: if this line overflowed AND there is a next non-empty line, join them and re-wrap
            if (reflowMode === "overflowOnly" && res.wrapped && idx + 1 < mergedLines.length && !startsWithAlignOrEmpty(mergedLines[idx + 1])) {
                var joined = para.replace(/\s+$/, "") + " " + mergedLines[idx + 1].replace(/^\s+/, "");
                idx += 2;
                while (idx < mergedLines.length && !startsWithAlignOrEmpty(mergedLines[idx])) {
                    var testRes = wrapParagraph(joined, maxWidth, face, curSize, bold, italic, widowProtect);
                    // Only keep joining if still overflowing into the next line
                    if (!testRes.wrapped) break;
                    joined = joined.replace(/\s+$/, "") + " " + mergedLines[idx].replace(/^\s+/, "");
                    idx++;
                }
                res = wrapParagraph(joined, maxWidth, face, curSize, bold, italic, widowProtect);
            } else {
                idx++;
            }

            if (res.wrapped) wrappedAny = true;
            curSize = res.endSize;
            for (var k = 0; k < res.lines.length; k++) {
                finalLines.push(res.lines[k]);
                isAutoBreakAfter.push(k < res.lines.length - 1);
            }
        }

        // Reconstruct string and record indices of auto-inserted \n
        var out = "";
        var autoIndices = Object.create(null);
        for (var j = 0; j < finalLines.length; j++) {
            if (j > 0) {
                if (isAutoBreakAfter[j - 1]) {
                    autoIndices[out.length] = true;
                }
                out += "\n";
            }
            out += finalLines[j];
        }
        return { text: out, autoBreakIndices: autoIndices, wrappedAny: wrappedAny };
    }

    // -------------------------------------------------------------------------
    // Window.prototype.contents owner tracking (Section 3)
    // -------------------------------------------------------------------------
    var contentsDesc = Object.getOwnPropertyDescriptor(Window.prototype, "contents");
    if (contentsDesc && contentsDesc.set) {
        Object.defineProperty(Window.prototype, "contents", {
            get: contentsDesc.get,
            set: function(value) {
                if (value) {
                    value._dfOwner = this;
                }
                contentsDesc.set.call(this, value);
            },
            configurable: true
        });
    }

    // -------------------------------------------------------------------------
    // Section 4: Window_Message wrapping, pagination, style preservation
    // -------------------------------------------------------------------------
    var _WM_initMembers = Window_Message.prototype.initMembers;
    Window_Message.prototype.initMembers = function() {
        _WM_initMembers.apply(this, arguments);
        this._dfResetState();
    };

    Window_Message.prototype._dfResetState = function() {
        this._dfAutoBreaks = Object.create(null);
        this._dfStyleColor = null;
        this._dfStyleFontSize = null;
        this._dfKeepShowFast = false;
        this._dfInCharDraw = false;
    };

    var _WM_terminateMessage = Window_Message.prototype.terminateMessage;
    Window_Message.prototype.terminateMessage = function() {
        this._dfResetState();
        _WM_terminateMessage.apply(this, arguments);
    };

    var _WM_startMessage = Window_Message.prototype.startMessage;
    Window_Message.prototype.startMessage = function() {
        this._dfResetState();
        _WM_startMessage.apply(this, arguments);
        if (!CFG.dialogueWrap || !this._textState || !this._textState.text) return;

        var ts = this._textState;
        var visibleW = Math.min(this.innerWidth, this.contents ? this.contents.width : this.innerWidth);
        var startX = this.newLineX(ts);
        var maxW = visibleW - startX - CFG.rightMargin;
        var face = this.contents ? this.contents.fontFace : $gameSystem.mainFontFace();
        var size = this.contents ? this.contents.fontSize : $gameSystem.mainFontSize();
        var bold = this.contents ? this.contents.fontBold : false;
        var italic = this.contents ? this.contents.fontItalic : false;

        var wrapped = wrapFullText(
            ts.text,
            maxW,
            face,
            size,
            bold,
            italic,
            CFG.reflowExplicitNewlines,
            CFG.widowProtection
        );
        if (wrapped.text !== ts.text) {
            ts.text = wrapped.text;
            this._dfAutoBreaks = wrapped.autoBreakIndices;
            ts.height = this.calcTextHeight(ts);
            if (typeof this.initializeMessageAutoCount === "function") {
                this.initializeMessageAutoCount();
            }
            logAdjustment({
                type: "dialogue_wrap",
                reflow: CFG.reflowExplicitNewlines,
                maxW: maxW,
                wrapped: wrapped.wrappedAny
            });
        }
    };

    // Preserve active color, fontSize, and \> across continuation pages
    var _WM_processEscapeCharacter = Window_Message.prototype.processEscapeCharacter;
    Window_Message.prototype.processEscapeCharacter = function(code, textState) {
        _WM_processEscapeCharacter.apply(this, arguments);
        if (code === "C" && this.contents) {
            this._dfStyleColor = this.contents.textColor;
        } else if ((code === "{" || code === "}") && this.contents) {
            this._dfStyleFontSize = this.contents.fontSize;
        } else if (code === ">") {
            this._dfKeepShowFast = true;
        } else if (code === "<") {
            this._dfKeepShowFast = false;
        }
    };

    var _WM_newPage = Window_Message.prototype.newPage;
    Window_Message.prototype.newPage = function(textState) {
        var isContinuation = textState && textState.index > 0;
        var savedColor = isContinuation ? this._dfStyleColor : null;
        var savedSize = isContinuation ? this._dfStyleFontSize : null;
        var savedFast = isContinuation ? this._dfKeepShowFast : false;

        // Skip leading newline on continuation page to avoid blank first line / empty page
        if (isContinuation && textState.text[textState.index] === "\n") {
            textState.index++;
        }

        _WM_newPage.apply(this, arguments);

        if (isContinuation && this.contents) {
            if (savedColor) {
                this.changeTextColor(savedColor);
                this._dfStyleColor = savedColor;
            }
            if (savedSize) {
                this.contents.fontSize = savedSize;
                this._dfStyleFontSize = savedSize;
            }
            if (savedFast) {
                this._showFast = true;
                this._dfKeepShowFast = true;
            }
            textState.height = this.calcTextHeight(textState);
        }
    };

    var _WM_needsNewPage = Window_Message.prototype.needsNewPage;
    Window_Message.prototype.needsNewPage = function(textState) {
        if (!CFG.dialoguePagination) {
            return _WM_needsNewPage.apply(this, arguments);
        }
        var visibleH = Math.min(this.innerHeight, this.contents ? this.contents.height : this.innerHeight);
        return (
            !this.isEndOfText(textState) &&
            textState.y + textState.height > visibleH
        );
    };

    // Whole-grapheme drawing (Section 3: prevent splitting surrogate pairs / combining marks / ZWJ emoji)
    var _WB_processCharacter = Window_Base.prototype.processCharacter;
    Window_Base.prototype.processCharacter = function(textState) {
        var text = textState.text;
        var idx = textState.index;
        var ch = text[idx];
        if (ch && ch.charCodeAt(0) >= 0x20) {
            var cp = text.codePointAt(idx);
            var end = idx + (cp > 0xFFFF ? 2 : 1);
            while (end < text.length) {
                var nextCp = text.codePointAt(end);
                var nextCh = String.fromCodePoint(nextCp);
                if (nextCp === 0xFE0E || nextCp === 0xFE0F || RE_COMBINING.test(nextCh)) {
                    end += nextCp > 0xFFFF ? 2 : 1;
                    continue;
                }
                if (nextCp === 0x200D && end + 1 < text.length) {
                    end += 1;
                    var afterCp = text.codePointAt(end);
                    end += afterCp > 0xFFFF ? 2 : 1;
                    continue;
                }
                break;
            }
            if (end > idx + 1) {
                textState.buffer += text.slice(idx, end);
                textState.index = end;
                return;
            }
        }
        return _WB_processCharacter.apply(this, arguments);
    };

    // Disable single-line label compression during Window_Message character drawing
    var _WM_flushTextState = Window_Message.prototype.flushTextState;
    Window_Message.prototype.flushTextState = function(textState) {
        this._dfInCharDraw = true;
        try {
            _WM_flushTextState.apply(this, arguments);
        } finally {
            this._dfInCharDraw = false;
        }
    };

    // -------------------------------------------------------------------------
    // Section 5: Window_Help block wrap + shrink if needed
    // -------------------------------------------------------------------------
    var _WH_refresh = Window_Help.prototype.refresh;
    Window_Help.prototype.refresh = function() {
        if (!CFG.helpBlockWrap || !this._text) {
            return _WH_refresh.apply(this, arguments);
        }
        var raw = this.convertEscapeCharacters(this._text);
        var pad = this.itemPadding();
        var maxW = this.innerWidth - pad * 2;
        var maxH = this.innerHeight;
        var baseSize = $gameSystem.mainFontSize();
        var face = $gameSystem.mainFontFace();

        // Check if text fits natively first (zero modification if already fits!)
        var nativeW = 0;
        var nativeLines = raw.split("\n");
        for (var i = 0; i < nativeLines.length; i++) {
            var w = measureTokens(tokenizeLine(nativeLines[i]), face, baseSize, false, false).width;
            if (w > nativeW) nativeW = w;
        }
        var nativeH = nativeLines.length * this.lineHeight();
        if (nativeW <= maxW && nativeH <= maxH) {
            return _WH_refresh.apply(this, arguments);
        }

        // Wrap and step down font size if height exceeds maxH
        this.contents.clear();
        var minSize = Math.max(12, Math.floor(baseSize * CFG.minFontRatio));
        var chosenSize = baseSize;
        var chosenText = raw;

        for (var sz = baseSize; sz >= minSize; sz--) {
            var wr = wrapFullText(raw, maxW, face, sz, false, false, "off", false);
            var lineCount = wr.text.split("\n").length;
            var lh = Math.ceil(this.lineHeight() * (sz / baseSize));
            if (lineCount * lh <= maxH) {
                chosenSize = sz;
                chosenText = wr.text;
                break;
            }
            chosenSize = sz;
            chosenText = wr.text;
        }

        var prevReset = this.resetFontSettings;
        var prevLH = this.lineHeight;
        var scaleRatio = chosenSize / baseSize;
        this.resetFontSettings = function() {
            prevReset.call(this);
            this.contents.fontSize = chosenSize;
        };
        this.lineHeight = function() {
            return Math.ceil(prevLH.call(this) * scaleRatio);
        };
        try {
            var rect = this.baseTextRect();
            this.drawTextEx(chosenText, rect.x, rect.y, rect.width);
        } finally {
            this.resetFontSettings = prevReset;
            this.lineHeight = prevLH;
        }
        logAdjustment({
            type: "help_block_wrap",
            owner: "Window_Help",
            baseSize: baseSize,
            chosenSize: chosenSize
        });
    };

    // -------------------------------------------------------------------------
    // Section 3: Single-line label fit on Bitmap.prototype.drawText
    // Compress <= 25%, then reduce font size down to minFontRatio; never 2x squash
    // -------------------------------------------------------------------------
    var _Bitmap_drawText = Bitmap.prototype.drawText;
    Bitmap.prototype.drawText = function(text, x, y, maxWidth, lineHeight, align) {
        if (!CFG.labelFit || !maxWidth || maxWidth <= 0 || this._dfSkipFit) {
            return _Bitmap_drawText.apply(this, arguments);
        }
        if (this._dfOwner && this._dfOwner._dfInCharDraw) {
            return _Bitmap_drawText.apply(this, arguments);
        }
        var str = String(text === undefined || text === null ? "" : text);
        if (str.length === 0) {
            return _Bitmap_drawText.apply(this, arguments);
        }

        var measured = this.measureTextWidth(str);
        if (measured <= maxWidth) {
            return _Bitmap_drawText.apply(this, arguments);
        }

        var ratio = maxWidth / measured;
        if (ratio >= CFG.minLabelScale) {
            // Engine drawText already compresses smoothly up to 1/ratio <= 1.33;
            // we allow <= 25% compression (ratio >= 0.75) directly and log it
            logAdjustment({
                type: "label_compress",
                owner: this._dfOwner ? this._dfOwner.constructor.name : "Bitmap",
                text: str,
                measured: Math.round(measured * 10) / 10,
                maxWidth: maxWidth,
                scale: Math.round(ratio * 100) / 100
            });
            return _Bitmap_drawText.apply(this, arguments);
        }

        // Needs font size reduction (never squash > 25%)
        var origSize = this.fontSize;
        var minSize = Math.max(10, Math.floor(origSize * CFG.minFontRatio));
        var newSize = origSize;
        for (var sz = origSize - 1; sz >= minSize; sz--) {
            this.fontSize = sz;
            var m2 = this.measureTextWidth(str);
            newSize = sz;
            if (m2 <= maxWidth / CFG.minLabelScale) {
                break;
            }
        }
        logAdjustment({
            type: "label_shrink",
            owner: this._dfOwner ? this._dfOwner.constructor.name : "Bitmap",
            text: str,
            origSize: origSize,
            newSize: newSize,
            maxWidth: maxWidth
        });
        this._dfSkipFit = true;
        try {
            return _Bitmap_drawText.call(this, str, x, y, maxWidth, lineHeight, align);
        } finally {
            this._dfSkipFit = false;
            this.fontSize = origSize;
        }
    };
})();
