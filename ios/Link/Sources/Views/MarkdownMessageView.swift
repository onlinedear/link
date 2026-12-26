import SwiftUI

private func normalizeInlineMarkdown(_ text: String) -> String {
    let patterns: [(String, String)] = [
        (#"\*\*([^*\n]+?[\p{P}])\*\*(?=[^\s\p{P}])"#, "**$1\u{200B}**"),
        (#"(?<!\*)\*([^*\n]+?[\p{P}])\*(?=[^\s\p{P}])(?!\*)"#, "*$1\u{200B}*"),
    ]
    return patterns.reduce(text) { value, pair in
        value.replacingOccurrences(of: pair.0, with: pair.1, options: .regularExpression)
    }
}

enum MarkdownBlock: Equatable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case list([MarkdownListItem])
    case table(MarkdownTable)
    case codeBlock(language: String?, text: String)
    case blockquote(String)
    case thematicBreak
}

enum MarkdownTableAlignment: Equatable {
    case left
    case center
    case right

    var textAlignment: TextAlignment {
        switch self {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }

    var frameAlignment: Alignment {
        switch self {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }
}

struct MarkdownTable: Equatable {
    let headers: [String]
    let alignments: [MarkdownTableAlignment]
    let rows: [[String]]
}

struct MarkdownListItem: Equatable {
    enum Marker: Equatable {
        case bullet
        case ordered(String)

        var text: String {
            switch self {
            case .bullet: return "•"
            case .ordered(let value): return value
            }
        }

        var isOrdered: Bool {
            if case .ordered = self { return true }
            return false
        }
    }

    let marker: Marker
    let text: String
    let indent: Int
}

enum MarkdownBlockParser {
    private struct Fence {
        let marker: Character
        let length: Int
        let language: String?
    }

    static func parse(_ raw: String) -> [MarkdownBlock] {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var list: [MarkdownListItem] = []
        var index = 0

        func flushParagraph() {
            guard !paragraph.isEmpty else { return }
            blocks.append(.paragraph(paragraph.joined(separator: "\n")))
            paragraph.removeAll()
        }

        func flushList() {
            guard !list.isEmpty else { return }
            blocks.append(.list(list))
            list.removeAll()
        }

        while index < lines.count {
            let line = lines[index]

            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                flushParagraph()
                flushList()
                index += 1
                continue
            }

            if let fence = fenceStart(line) {
                flushParagraph()
                flushList()
                var codeLines: [String] = []
                index += 1
                while index < lines.count, !isFenceEnd(lines[index], fence: fence) {
                    codeLines.append(lines[index])
                    index += 1
                }
                if index < lines.count { index += 1 }
                blocks.append(.codeBlock(language: fence.language, text: codeLines.joined(separator: "\n")))
                continue
            }

            if isThematicBreak(line) {
                flushParagraph()
                flushList()
                blocks.append(.thematicBreak)
                index += 1
                continue
            }

            if let heading = heading(line) {
                flushParagraph()
                flushList()
                blocks.append(.heading(level: heading.level, text: heading.text))
                index += 1
                continue
            }

            if isBlockquote(line) {
                flushParagraph()
                flushList()
                var quoteLines: [String] = []
                while index < lines.count, isBlockquote(lines[index]) {
                    quoteLines.append(stripBlockquote(lines[index]))
                    index += 1
                }
                blocks.append(.blockquote(quoteLines.joined(separator: "\n")))
                continue
            }

            if let parsedTable = table(lines, at: index) {
                flushParagraph()
                flushList()
                blocks.append(.table(parsedTable.table))
                index = parsedTable.nextIndex
                continue
            }

            if let item = listItem(line) {
                flushParagraph()
                list.append(item)
                index += 1
                while index < lines.count {
                    let next = lines[index]
                    guard !next.trimmingCharacters(in: .whitespaces).isEmpty,
                          listItem(next) == nil,
                          heading(next) == nil,
                          !isBlockquote(next),
                          fenceStart(next) == nil,
                          !isThematicBreak(next),
                          leadingIndent(next) > 0,
                          let existing = list.popLast() else { break }
                    list.append(MarkdownListItem(
                        marker: existing.marker,
                        text: existing.text + " " + next.trimmingCharacters(in: .whitespaces),
                        indent: existing.indent
                    ))
                    index += 1
                }
                continue
            }

            flushList()
            paragraph.append(line.trimmingCharacters(in: .whitespaces))
            index += 1
        }

        flushParagraph()
        flushList()
        return blocks
    }

    private static func leadingIndent(_ line: String) -> Int {
        var count = 0
        for character in line {
            if character == " " {
                count += 1
            } else if character == "\t" {
                count += 4
            } else {
                break
            }
        }
        return count
    }

    private static func heading(_ line: String) -> (level: Int, text: String)? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let level = trimmed.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(level) else { return nil }
        let rest = trimmed.dropFirst(level)
        guard rest.first == " " || rest.first == "\t" else { return nil }
        let text = rest.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return (level, text)
    }

    private static func fenceStart(_ line: String) -> Fence? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        let length = trimmed.prefix(while: { $0 == first }).count
        guard length >= 3 else { return nil }
        let info = trimmed.dropFirst(length).trimmingCharacters(in: .whitespaces)
        if first == "`" && info.contains("`") { return nil }
        let language = info.split(whereSeparator: { $0 == " " || $0 == "\t" }).first.map(String.init)
        return Fence(marker: first, length: length, language: language)
    }

    private static func isFenceEnd(_ line: String, fence: Fence) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard let first = trimmed.first, first == fence.marker else { return false }
        let length = trimmed.prefix(while: { $0 == first }).count
        return length >= fence.length
            && trimmed.dropFirst(length).trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func isThematicBreak(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard let first = trimmed.first, "-*_".contains(first) else { return false }
        let characters = trimmed.filter { !$0.isWhitespace }
        return characters.count >= 3 && characters.allSatisfy { $0 == first }
    }

    private static func isBlockquote(_ line: String) -> Bool {
        line.trimmingCharacters(in: .whitespaces).hasPrefix(">")
    }

    private static func stripBlockquote(_ line: String) -> String {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix(">") else { return trimmed }
        let rest = trimmed.dropFirst()
        return rest.first == " " ? String(rest.dropFirst()) : String(rest)
    }

    private static func listItem(_ line: String) -> MarkdownListItem? {
        let indentation = leadingIndent(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard let first = trimmed.first else { return nil }

        let marker: MarkdownListItem.Marker
        let contentStart: String.Index
        if "-*+".contains(first) {
            let afterMarker = trimmed.index(after: trimmed.startIndex)
            guard afterMarker < trimmed.endIndex,
                  trimmed[afterMarker] == " " || trimmed[afterMarker] == "\t" else { return nil }
            marker = .bullet
            contentStart = afterMarker
        } else {
            let digits = trimmed.prefix(while: { $0.isNumber })
            guard !digits.isEmpty else { return nil }
            let afterDigits = trimmed.index(trimmed.startIndex, offsetBy: digits.count)
            guard afterDigits < trimmed.endIndex,
                  trimmed[afterDigits] == "." || trimmed[afterDigits] == ")" else { return nil }
            let afterPunctuation = trimmed.index(after: afterDigits)
            guard afterPunctuation < trimmed.endIndex,
                  trimmed[afterPunctuation] == " " || trimmed[afterPunctuation] == "\t" else { return nil }
            marker = .ordered(String(digits) + String(trimmed[afterDigits]))
            contentStart = afterPunctuation
        }

        let text = trimmed[contentStart...].trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return MarkdownListItem(marker: marker, text: text, indent: min(indentation / 2, 4))
    }

    private static func table(_ lines: [String], at index: Int) -> (table: MarkdownTable, nextIndex: Int)? {
        guard index + 1 < lines.count else { return nil }
        let headerLine = lines[index]
        let delimiterLine = lines[index + 1]
        guard headerLine.contains("|") || delimiterLine.contains("|") else { return nil }

        let headers = tableCells(headerLine)
        let delimiters = tableCells(delimiterLine)
        guard !headers.isEmpty,
              headers.count == delimiters.count,
              let alignments = tableAlignments(delimiters) else { return nil }

        var rows: [[String]] = []
        var nextIndex = index + 2
        while nextIndex < lines.count {
            let line = lines[nextIndex]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty
                || fenceStart(line) != nil
                || heading(line) != nil
                || isBlockquote(line)
                || isThematicBreak(line)
                || listItem(line) != nil
                || !line.contains("|") {
                break
            }
            var cells = tableCells(line)
            if cells.count < headers.count {
                cells += Array(repeating: "", count: headers.count - cells.count)
            } else if cells.count > headers.count {
                cells = Array(cells.prefix(headers.count))
            }
            rows.append(cells)
            nextIndex += 1
        }

        return (
            MarkdownTable(headers: headers, alignments: alignments, rows: rows),
            nextIndex
        )
    }

    private static func tableCells(_ line: String) -> [String] {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return [] }
        let characters = Array(trimmed)
        var cells: [String] = []
        var current = ""
        var cursor = 0
        while cursor < characters.count {
            let character = characters[cursor]
            if character == "\\", cursor + 1 < characters.count, characters[cursor + 1] == "|" {
                current.append("|")
                cursor += 2
                continue
            }
            if character == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(character)
            }
            cursor += 1
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        if trimmed.first == "|", !cells.isEmpty {
            cells.removeFirst()
        }
        if hasTrailingUnescapedPipe(trimmed), !cells.isEmpty {
            cells.removeLast()
        }
        return cells
    }

    private static func hasTrailingUnescapedPipe(_ line: String) -> Bool {
        guard line.last == "|" else { return false }
        var backslashes = 0
        var cursor = line.index(before: line.endIndex)
        while cursor > line.startIndex {
            cursor = line.index(before: cursor)
            if line[cursor] == "\\" {
                backslashes += 1
            } else {
                break
            }
        }
        return backslashes % 2 == 0
    }

    private static func tableAlignments(_ cells: [String]) -> [MarkdownTableAlignment]? {
        guard !cells.isEmpty else { return nil }
        var alignments: [MarkdownTableAlignment] = []
        for cell in cells {
            let trimmed = cell.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { return nil }
            let left = trimmed.hasPrefix(":")
            let right = trimmed.hasSuffix(":")
            let dashes = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            if left && right {
                alignments.append(.center)
            } else if right {
                alignments.append(.right)
            } else {
                alignments.append(.left)
            }
        }
        return alignments
    }
}

struct MarkdownMessageView: View {
    let raw: String
    let fontSize: CGFloat
    let lineSpacing: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(MarkdownBlockParser.parse(raw).enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .textSelection(.enabled)
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            let size = headingSize(level)
            inlineText(text, size: size)
                .font(ArkFont.semibold(size))
        case .paragraph(let text):
            inlineText(text, size: fontSize)
        case .list(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(item.marker.text)
                            .font(ArkFont.regular(fontSize))
                            .foregroundStyle(.secondary)
                            .frame(minWidth: item.marker.isOrdered ? 18 : 8, alignment: .trailing)
                        inlineText(item.text, size: fontSize)
                    }
                    .padding(.leading, CGFloat(item.indent) * 12)
                }
            }
        case .table(let table):
            tableScrollView(table)
        case .codeBlock(let language, let text):
            VStack(alignment: .leading, spacing: 5) {
                if let language, !language.isEmpty {
                    Text(language.lowercased())
                        .font(ArkFont.mono(9.5))
                        .foregroundStyle(.secondary)
                }
                Text(text)
                    .font(ArkFont.mono(11.8))
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(ArkTheme.hairline, lineWidth: 0.7)
            )
        case .blockquote(let text):
            inlineText(text, size: fontSize)
                .padding(.leading, 10)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(ArkTheme.accent.opacity(0.45))
                        .frame(width: 3)
                }
        case .thematicBreak:
            Rectangle()
                .fill(ArkTheme.hairline)
                .frame(height: 1)
        }
    }

    private func inlineText(_ text: String, size: CGFloat) -> some View {
        Text(attributedMarkdown(text))
            .font(ArkFont.regular(size))
            .lineSpacing(lineSpacing)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func attributedMarkdown(_ text: String) -> AttributedString {
        (try? AttributedString(
            markdown: normalizeInlineMarkdown(text),
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(text)
    }

    private func headingSize(_ level: Int) -> CGFloat {
        switch level {
        case 1: return 18
        case 2: return 16.5
        case 3: return 15
        default: return fontSize + 0.5
        }
    }

    private func tableScrollView(_ table: MarkdownTable) -> some View {
        let widths = columnWidths(table)
        let totalWidth = widths.reduce(0, +)
        return ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                tableRow(table.headers, widths: widths, alignments: table.alignments, isHeader: true)
                Rectangle()
                    .fill(ArkTheme.hairline)
                    .frame(width: totalWidth, height: 0.7)
                ForEach(Array(table.rows.enumerated()), id: \.offset) { index, row in
                    if index > 0 {
                        Rectangle()
                            .fill(ArkTheme.hairline)
                            .frame(width: totalWidth, height: 0.7)
                    }
                    tableRow(row, widths: widths, alignments: table.alignments, isHeader: false)
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(ArkTheme.hairline, lineWidth: 0.7)
            )
        }
    }

    private func tableRow(
        _ cells: [String],
        widths: [CGFloat],
        alignments: [MarkdownTableAlignment],
        isHeader: Bool
    ) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(Array(widths.enumerated()), id: \.offset) { column, width in
                let alignment = column < alignments.count ? alignments[column] : .left
                let text = column < cells.count ? cells[column] : ""
                Text(attributedMarkdown(text))
                    .font(isHeader ? ArkFont.semibold(fontSize - 0.3) : ArkFont.regular(fontSize - 0.5))
                    .lineSpacing(isHeader ? 2.5 : lineSpacing - 1)
                    .multilineTextAlignment(alignment.textAlignment)
                    .frame(width: max(width - 16, 24), alignment: alignment.frameAlignment)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 7)
                    .overlay(alignment: .trailing) {
                        if column < widths.count - 1 {
                            Rectangle()
                                .fill(ArkTheme.hairline)
                                .frame(width: 0.7)
                        }
                    }
            }
        }
        .background(isHeader ? ArkTheme.subtleFill : .clear)
    }

    private func columnWidths(_ table: MarkdownTable) -> [CGFloat] {
        table.headers.indices.map { column in
            let texts = [table.headers[column]] + table.rows.map { column < $0.count ? $0[column] : "" }
            let longest = texts.map(\.count).max() ?? 0
            let estimated = CGFloat(longest) * (fontSize * 0.62) + 18
            return min(max(estimated, 60), 150)
        }
    }
}

struct InlineMarkdownText: View {
    let raw: String
    let fontSize: CGFloat
    let lineSpacing: CGFloat

    var body: some View {
        Text((try? AttributedString(
            markdown: normalizeInlineMarkdown(raw),
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(raw))
            .font(ArkFont.regular(fontSize))
            .lineSpacing(lineSpacing)
            .fixedSize(horizontal: false, vertical: true)
    }
}
