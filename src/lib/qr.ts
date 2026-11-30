/**
 * Pure TypeScript ISO/IEC 18004 QR Code Matrix Generator (Byte mode, EC Level L, Versions 1-6).
 *
 * Zero external dependencies — encodes up to 134 UTF-8 bytes (more than enough for any
 * `WIFI:T:WPA;S:<ssid>;P:<pass>;;` payload) into a boolean `size x size` module matrix ready
 * for crisp Cairo rendering.
 */

// Version 1-6 Level-L parameters: [version, totalCodewords, ecCodewordsPerBlock, numBlocks, alignCenters]
const QR_VERSIONS: ReadonlyArray<{
	v: number;
	total: number;
	ecPerBlock: number;
	blocks: number;
	align: number[];
}> = [
	{ v: 1, total: 26, ecPerBlock: 7, blocks: 1, align: [] },
	{ v: 2, total: 44, ecPerBlock: 10, blocks: 1, align: [6, 18] },
	{ v: 3, total: 70, ecPerBlock: 15, blocks: 1, align: [6, 22] },
	{ v: 4, total: 100, ecPerBlock: 20, blocks: 1, align: [6, 26] },
	{ v: 5, total: 134, ecPerBlock: 26, blocks: 1, align: [6, 30] },
	{ v: 6, total: 172, ecPerBlock: 18, blocks: 2, align: [6, 34] }
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
	let x = 1;
	for (let i = 0; i < 255; i++) {
		GF_EXP[i] = x;
		GF_LOG[x] = i;
		x <<= 1;
		if (x & 0x100) x ^= 0x11d;
	}
	for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
	if (a === 0 || b === 0) return 0;
	return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
	// Generator polynomial (x - a^0)(x - a^1)...(x - a^(ecCount-1))
	let gen = new Uint8Array([1]);
	for (let i = 0; i < ecCount; i++) {
		const next = new Uint8Array(gen.length + 1);
		const root = GF_EXP[i];
		for (let j = 0; j < gen.length; j++) {
			next[j] ^= gen[j];
			next[j + 1] ^= gfMul(gen[j], root);
		}
		gen = next;
	}
	const rem = new Uint8Array(ecCount);
	for (let i = 0; i < data.length; i++) {
		const factor = data[i] ^ rem[0];
		rem.copyWithin(0, 1);
		rem[ecCount - 1] = 0;
		for (let j = 0; j < ecCount; j++) {
			rem[j] ^= gfMul(gen[j + 1], factor);
		}
	}
	return rem;
}

export interface QrMatrix {
	size: number;
	modules: boolean[][];
}

export function generateQrMatrix(text: string): QrMatrix | null {
	const bytes = new TextEncoder().encode(text);
	const ver = QR_VERSIONS.find((c) => {
		const dataCap = c.total - c.ecPerBlock * c.blocks;
		// 4-bit mode (0100) + 8-bit length + payload bytes
		return bytes.length + 2 <= dataCap;
	});
	if (!ver) return null;

	const dataCap = ver.total - ver.ecPerBlock * ver.blocks;
	const bits: number[] = [];
	const pushBits = (val: number, len: number) => {
		for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
	};

	// Byte mode (0100) + 8-bit char count + payload + terminator
	pushBits(0b0100, 4);
	pushBits(bytes.length, 8);
	for (const b of bytes) pushBits(b, 8);
	const maxBits = dataCap * 8;
	for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
	while (bits.length % 8 !== 0) bits.push(0);

	const dataCw = new Uint8Array(dataCap);
	for (let i = 0; i < bits.length / 8; i++) {
		let v = 0;
		for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
		dataCw[i] = v;
	}
	let padToggle = true;
	for (let i = bits.length / 8; i < dataCap; i++) {
		dataCw[i] = padToggle ? 0xec : 0x11;
		padToggle = !padToggle;
	}

	// Split into blocks, compute Reed-Solomon EC, interleave
	const blockLen = dataCap / ver.blocks;
	const dataBlocks: Uint8Array[] = [];
	const ecBlocks: Uint8Array[] = [];
	for (let b = 0; b < ver.blocks; b++) {
		const slice = dataCw.subarray(b * blockLen, (b + 1) * blockLen);
		dataBlocks.push(slice);
		ecBlocks.push(rsComputeEcc(slice, ver.ecPerBlock));
	}

	const finalCw: number[] = [];
	for (let i = 0; i < blockLen; i++) {
		for (let b = 0; b < ver.blocks; b++) finalCw.push(dataBlocks[b][i]);
	}
	for (let i = 0; i < ver.ecPerBlock; i++) {
		for (let b = 0; b < ver.blocks; b++) finalCw.push(ecBlocks[b][i]);
	}

	// Build module grid
	const size = ver.v * 4 + 17;
	const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
	const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

	const setFunc = (r: number, c: number, dark: boolean) => {
		if (r < 0 || r >= size || c < 0 || c >= size) return;
		modules[r][c] = dark;
		isFunc[r][c] = true;
	};

	// Finder patterns + separators
	const drawFinder = (tr: number, tc: number) => {
		for (let dr = -1; dr <= 7; dr++) {
			for (let dc = -1; dc <= 7; dc++) {
				const r = tr + dr;
				const c = tc + dc;
				if (r < 0 || r >= size || c < 0 || c >= size) continue;
				const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
				const dark = dist !== 2 && dist !== 4;
				setFunc(r, c, dark);
			}
		}
	};
	drawFinder(0, 0);
	drawFinder(0, size - 7);
	drawFinder(size - 7, 0);

	// Timing patterns
	for (let i = 8; i < size - 8; i++) {
		setFunc(6, i, i % 2 === 0);
		setFunc(i, 6, i % 2 === 0);
	}

	// Alignment patterns
	for (const ar of ver.align) {
		for (const ac of ver.align) {
			if ((ar < 9 && ac < 9) || (ar < 9 && ac > size - 10) || (ar > size - 10 && ac < 9)) continue;
			for (let dr = -2; dr <= 2; dr++) {
				for (let dc = -2; dc <= 2; dc++) {
					const dist = Math.max(Math.abs(dr), Math.abs(dc));
					setFunc(ar + dr, ac + dc, dist !== 1);
				}
			}
		}
	}

	// Reserve format info areas + dark module
	for (let i = 0; i <= 8; i++) {
		if (i !== 6) {
			setFunc(8, i, false);
			setFunc(i, 8, false);
		}
	}
	for (let i = 0; i < 8; i++) {
		setFunc(8, size - 1 - i, false);
		setFunc(size - 1 - i, 8, false);
	}
	setFunc(size - 8, 8, true); // fixed dark module

	// Place data bits in upward/downward 2-column zig-zag with Mask 0 ((r + c) % 2 === 0)
	let bitIdx = 0;
	const totalBits = finalCw.length * 8;
	let upward = true;
	for (let right = size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5; // skip vertical timing column
		for (let vert = 0; vert < size; vert++) {
			const r = upward ? size - 1 - vert : vert;
			for (let j = 0; j < 2; j++) {
				const c = right - j;
				if (isFunc[r][c]) continue;
				const bit = bitIdx < totalBits ? (finalCw[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0;
				bitIdx++;
				const mask = (r + c) % 2 === 0 ? 1 : 0;
				modules[r][c] = (bit ^ mask) === 1;
			}
		}
		upward = !upward;
	}

	// Format info for EC Level L (01) + Mask 0 (000) -> data=0b01000, BCH+XOR mask = 0x77C4 (15 bits)
	const FORMAT_BITS_L_M0 = 0x77c4;
	const getFmtBit = (i: number) => ((FORMAT_BITS_L_M0 >>> i) & 1) === 1;

	// Around top-left finder
	for (let i = 0; i <= 5; i++) modules[8][i] = getFmtBit(14 - i);
	modules[8][7] = getFmtBit(8);
	modules[8][8] = getFmtBit(7);
	modules[7][8] = getFmtBit(6);
	for (let i = 0; i <= 5; i++) modules[5 - i][8] = getFmtBit(5 - i);

	// Bottom-left & top-right copies
	for (let i = 0; i <= 6; i++) modules[size - 1 - i][8] = getFmtBit(14 - i);
	for (let i = 0; i <= 7; i++) modules[8][size - 8 + i] = getFmtBit(7 - i);

	return { size, modules };
}

function escapeWifiField(val: string): string {
	return val.replace(/([\\;,:"])/g, '\\$1');
}

export function buildWifiQrString(ssid: string, password: string, security: string): string {
	const sec = !security || security.toLowerCase() === 'open' ? 'nopass' : /wep/i.test(security) ? 'WEP' : 'WPA';
	const s = escapeWifiField(ssid);
	const p = escapeWifiField(password);
	return sec === 'nopass' ? `WIFI:T:nopass;S:${s};;` : `WIFI:T:${sec};S:${s};P:${p};;`;
}
