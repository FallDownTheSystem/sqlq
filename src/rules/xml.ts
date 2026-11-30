export interface XmlElement {
	/** Local name, without a namespace prefix. */
	name: string;
	attrs: Record<string, string>;
	children: XmlElement[];
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const NAME = /<([A-Za-z_][\w.:-]*)/y;
const ATTRIBUTE = /([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/y;

function decode(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, entity: string) => {
		if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
		if (entity.startsWith('#')) return String.fromCodePoint(parseInt(entity.slice(1), 10));
		const value = ENTITIES[entity];
		if (value === undefined) throw new Error(`Unknown XML entity ${whole}`);
		return value;
	});
}

/**
 * A strict parser for the well-formed XML SQL Server produces (showplans):
 * elements and attributes only. Text content is skipped; DTDs are refused.
 * Anything malformed throws, so a damaged plan can never be half-read.
 */
export function parseXml(xml: string): XmlElement {
	let i = 0;
	const root: XmlElement = { name: '#document', attrs: {}, children: [] };
	const stack: XmlElement[] = [root];

	const fail = (message: string): never => {
		throw new Error(`Malformed XML at ${i}: ${message}`);
	};

	while (i < xml.length) {
		const open = xml.indexOf('<', i);
		if (open === -1) break;
		i = open;
		if (xml.startsWith('<?', i)) {
			const end = xml.indexOf('?>', i);
			if (end === -1) fail('unterminated declaration');
			i = end + 2;
			continue;
		}
		if (xml.startsWith('<!--', i)) {
			const end = xml.indexOf('-->', i);
			if (end === -1) fail('unterminated comment');
			i = end + 3;
			continue;
		}
		if (xml.startsWith('<![CDATA[', i)) {
			const end = xml.indexOf(']]>', i);
			if (end === -1) fail('unterminated CDATA');
			i = end + 3;
			continue;
		}
		if (xml.startsWith('<!', i)) fail('DTDs are not supported');
		if (xml.startsWith('</', i)) {
			const end = xml.indexOf('>', i);
			if (end === -1) fail('unterminated end tag');
			const name = xml.slice(i + 2, end).trim().replace(/^.*:/, '');
			const current = stack.pop();
			if (!current || current === root || current.name !== name) fail(`unexpected </${name}>`);
			i = end + 1;
			continue;
		}

		NAME.lastIndex = i;
		const nameMatch = NAME.exec(xml);
		if (!nameMatch) fail('bad start tag');
		const element: XmlElement = { name: nameMatch![1]!.replace(/^.*:/, ''), attrs: {}, children: [] };
		i += nameMatch![0].length;

		for (;;) {
			while (/\s/.test(xml[i] ?? '')) i++;
			if (xml.startsWith('/>', i)) {
				stack[stack.length - 1]!.children.push(element);
				i += 2;
				break;
			}
			if (xml[i] === '>') {
				stack[stack.length - 1]!.children.push(element);
				stack.push(element);
				i++;
				break;
			}
			ATTRIBUTE.lastIndex = i;
			const attr = ATTRIBUTE.exec(xml);
			if (!attr) fail('bad attribute');
			element.attrs[attr![1]!.replace(/^.*:/, '')] = decode(attr![3] ?? attr![4] ?? '');
			i += attr![0].length;
		}
	}

	if (stack.length !== 1) fail('unclosed elements');
	const [document] = root.children;
	if (!document || root.children.length !== 1) fail('expected one root element');
	return document!;
}

/** Every descendant element, depth first, including the element itself. */
export function* walk(element: XmlElement): Generator<XmlElement> {
	yield element;
	for (const child of element.children) yield* walk(child);
}

export function child(element: XmlElement, name: string): XmlElement | undefined {
	return element.children.find(c => c.name === name);
}

export function children(element: XmlElement, name: string): XmlElement[] {
	return element.children.filter(c => c.name === name);
}
