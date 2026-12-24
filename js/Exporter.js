/**
 * LoopKnife™ v1.0.0
 * Developed by JDSherbert - Released under the MIT License.
 */

export class Exporter {

	static async export(session) {
		const extension = this.getExtension(session.fileInfo.name);

		// Only supports .ogg and .wav for now, more to add in later updates (YAGNI)
		switch (extension) {
			case ".ogg":
				return await this.exportOgg(session);
			case ".wav":
				return await this.exportWav(session);
			default:
				throw new Error(`Unsupported export format: ${extension}`);
		}
	}

	static getExtension(filename) {
		const lastDot = filename.lastIndexOf(".");
		if (lastDot === -1) return "";
		return filename.slice(lastDot).toLowerCase();
	}

	static async exportOgg(session) {
		const original = session.engine.originalBytes; // ArrayBuffer
		const loop = session.loop;
		const sr = session.engine.buffer.sampleRate;
		const { start, end } = loop.toSamples(sr);

		try {
			const modifiedBuffer = this.injectOggLoopTags(original, start, end);
			this.downloadOgg(modifiedBuffer, session.fileInfo.name);
		} catch (e) {
			console.error("Failed to inject Ogg loop tags, exporting original", e);
			this.downloadOgg(original, session.fileInfo.name);
		}
	}

	// Rewrites the tags and copies every audio page across untouched, so the sound and its timing can't change.
	static injectOggLoopTags(buffer, loopStart, loopEnd) {
		const srcU8 = new Uint8Array(buffer);
		const pages = this.parseOggPages(srcU8);

		// Vorbis starts with three header packets (identification, comments, setup), and audio begins on a new page
		const packets = [];
		let currentPacket = [];
		let headerPageCount = 0;

		while (packets.length < 3 && headerPageCount < pages.length) {
			const page = pages[headerPageCount++];
			let bodyOffset = 27 + page[26];

			for (const len of page.subarray(27, bodyOffset)) {
				currentPacket.push(...page.subarray(bodyOffset, bodyOffset + len));
				bodyOffset += len;

				// If the lacing value is less than 255, it signals the end of a physical logical packet
				if (len < 255) {
					packets.push(new Uint8Array(currentPacket));
					currentPacket = [];
				}
			}
		}

		if (packets.length !== 3 || currentPacket.length > 0) {
			throw new Error("Could not parse Vorbis header packets from file.");
		}

		const serial = new DataView(pages[0].buffer).getUint32(14, true);
		const comments = this.buildCommentPacket(packets[1], loopStart, loopEnd);
		const headerPages = [pages[0], ...this.buildOggHeaderPages([comments, packets[2]], serial)];

		// The new headers may take a different number of pages, so renumber the audio pages that follow
		const audioPages = pages.slice(headerPageCount);
		audioPages.forEach((page, i) => {
			const view = new DataView(page.buffer);
			if (view.getUint32(14, true) !== serial) return;
			view.setUint32(18, headerPages.length + i, true);
			this.writeOggCrc(page);
		});

		return this.concatBytes([...headerPages, ...audioPages]).buffer;
	}

	static parseOggPages(srcU8) {
		const pages = [];
		let offset = 0;

		while (offset + 27 <= srcU8.length) {
			// Check for OggS magic header
			if (srcU8[offset] !== 0x4f || srcU8[offset + 1] !== 0x67 || srcU8[offset + 2] !== 0x67 || srcU8[offset + 3] !== 0x53) {
				break; // End of valid data stream or EOF reached
			}

			const headerLen = 27 + srcU8[offset + 26];
			let pageLen = headerLen;
			for (const len of srcU8.subarray(offset + 27, offset + headerLen)) pageLen += len;

			pages.push(srcU8.slice(offset, offset + pageLen));
			offset += pageLen;
		}

		return pages;
	}

	static buildCommentPacket(commentPacket, loopStart, loopEnd) {
		if (commentPacket[0] !== 0x03 || String.fromCharCode(...commentPacket.subarray(1, 7)) !== "vorbis") {
			throw new Error("Packet index 1 is missing valid Vorbis comment markers.");
		}

		const view = new DataView(commentPacket.buffer);
		const encoder = new TextEncoder();
		const decoder = new TextDecoder();
		let ptr = 7;

		const readBlock = () => {
			const len = view.getUint32(ptr, true); ptr += 4;
			const bytes = commentPacket.subarray(ptr, ptr + len); ptr += len;
			return bytes;
		};

		const vendor = readBlock();
		const count = view.getUint32(ptr, true); ptr += 4;

		// Strip any pre-existing loop boundaries to avoid duplicates
		const existing = [];
		for (let i = 0; i < count; i++) {
			const comment = readBlock();
			if (!/^LOOP(START|LENGTH|END)=/i.test(decoder.decode(comment))) existing.push(comment);
		}

		// RPG Maker reads LOOPSTART and LOOPLENGTH, and only near the start of the packet, so these go first.
		// Other tools read LOOPEND.
		const comments = [
			encoder.encode(`LOOPSTART=${loopStart}`),
			encoder.encode(`LOOPLENGTH=${loopEnd - loopStart}`),
			encoder.encode(`LOOPEND=${loopEnd}`),
			...existing
		];

		const uint32 = (value) => {
			const bytes = new Uint8Array(4);
			new DataView(bytes.buffer).setUint32(0, value, true);
			return bytes;
		};

		return this.concatBytes([
			commentPacket.subarray(0, 7),
			uint32(vendor.length), vendor,
			uint32(comments.length), ...comments.flatMap(c => [uint32(c.length), c]),
			new Uint8Array([1]) // Framing bit
		]);
	}

	static buildOggHeaderPages(packets, serialNumber) {
		// Every packet ends with a lacing value under 255, even when that value is 0
		const lacing = packets.flatMap(p => [...new Array(Math.floor(p.length / 255)).fill(255), p.length % 255]);
		const body = this.concatBytes(packets);
		const pages = [];
		let bodyOffset = 0;

		for (let i = 0; i < lacing.length; i += 255) {
			const segments = lacing.slice(i, i + 255);
			const bodyLen = segments.reduce((sum, len) => sum + len, 0);
			const page = new Uint8Array(27 + segments.length + bodyLen);
			const view = new DataView(page.buffer);

			page.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
			page[5] = i > 0 && lacing[i - 1] === 255 ? 0x01 : 0; // Continues a packet from the page before

			// Header pages have position 0, or -1 when no packet ends on them
			view.setBigInt64(6, segments.some(len => len < 255) ? 0n : -1n, true);
			view.setUint32(14, serialNumber, true);
			view.setUint32(18, pages.length + 1, true);
			page[26] = segments.length;
			page.set(segments, 27);
			page.set(body.subarray(bodyOffset, bodyOffset + bodyLen), 27 + segments.length);
			bodyOffset += bodyLen;

			this.writeOggCrc(page);
			pages.push(page);
		}

		return pages;
	}

	static writeOggCrc(page) {
		const view = new DataView(page.buffer);
		view.setUint32(22, 0, true); // The checksum is worked out with its own field at zero
		view.setUint32(22, this.computeOggCrc(page), true);
	}

	static concatBytes(arrays) {
		const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
		let offset = 0;
		for (const a of arrays) {
			out.set(a, offset);
			offset += a.length;
		}
		return out;
	}

	static computeOggCrc(uint8Array) {
		let crc = 0;
		for (let i = 0; i < uint8Array.length; i++) {
			const byte = uint8Array[i];
			crc ^= (byte << 24);
			for (let j = 0; j < 8; j++) {
				if (crc & 0x80000000) {
					crc = (crc << 1) ^ 0x04c11db7;
				} else {
					crc <<= 1;
				}
			}
		}
		return crc >>> 0;
	}

	static downloadOgg(buffer, filename) {
		const blob = new Blob([buffer], { type: "audio/ogg" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = filename.replace(/\.[^/.]+$/, "") + "_loop.ogg";
		a.click();
		URL.revokeObjectURL(url);
	}

	static async exportWav(session) {
		const original = session.engine.originalBytes;
		const loop = session.loop;
		const sr = session.engine.buffer.sampleRate;
		const { start, end } = loop.toSamples(sr);

		let chunks = this.parseChunks(original);
		// Wipe old structures out completely
		chunks = chunks.filter(c => c.id !== "smpl" && c.id !== "id3 " && c.id !== "LIST");

		// Hardware/Engine Chunk
		const smplChunkBuffer = this.buildSmplChunk(start, end);
		chunks.push({
			id: "smpl",
			size: smplChunkBuffer.byteLength,
			data: new Uint8Array(smplChunkBuffer)
		});

		// Metadata Editor Chunk
		const id3ChunkBuffer = this.buildId3Chunk(start, end);
		chunks.push({
			id: "id3 ",
			size: id3ChunkBuffer.byteLength,
			data: new Uint8Array(id3ChunkBuffer)
		});

		const newBuffer = this.rebuildWav(chunks);
		this.downloadWav(newBuffer, session.fileInfo.name);
	}

	static parseChunks(buffer) {
		const view = new DataView(buffer);
		const bytes = new Uint8Array(buffer);
		let offset = 12;
		const chunks = [];

		while (offset < buffer.byteLength - 8) {
			const id = String.fromCharCode(
				view.getUint8(offset),
				view.getUint8(offset + 1),
				view.getUint8(offset + 2),
				view.getUint8(offset + 3)
			);
			const size = view.getUint32(offset + 4, true);
			const dataStart = offset + 8;
			const dataEnd = dataStart + size;
			const data = bytes.slice(dataStart, dataEnd);

			chunks.push({ id, size, data });
			offset = dataEnd;
			if (size % 2 === 1) offset++;
		}
		return chunks;
	}

	// A smpl loop's end is the last sample played, but endSample is the one after it (as LOOPEND is)
	static buildSmplChunk(startSample, endSample) {
		const size = 36 + 24;
		const buffer = new ArrayBuffer(size);
		const view = new DataView(buffer);

		// rebuild smpl chunk manually
		let o = 0;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 60, true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 1, true); o += 4;
		view.setUint32(o, 0, true); o += 4;

		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, startSample, true); o += 4;
		view.setUint32(o, Math.max(startSample, endSample - 1), true); o += 4;
		view.setUint32(o, 0, true); o += 4;
		view.setUint32(o, 0, true); o += 4;

		return buffer;
	}

	static buildId3Chunk(loopStart, loopEnd) {
		const encoder = new TextEncoder();

		const makeTxxxFrame = (description, value) => {
			const descBytes = encoder.encode(description);
			const valBytes = encoder.encode(value);
			const payloadSize = 1 + descBytes.length + 1 + valBytes.length;
			const frameBuffer = new ArrayBuffer(10 + payloadSize);
			const frameView = new DataView(frameBuffer);
			const frameU8 = new Uint8Array(frameBuffer);

			frameU8.set(encoder.encode("TXXX"), 0);
			frameView.setUint32(4, payloadSize, false);
			frameView.setUint16(8, 0, false);

			frameU8[10] = 0;
			frameU8.set(descBytes, 11);
			frameU8[11 + descBytes.length] = 0;
			frameU8.set(valBytes, 12 + descBytes.length);

			return new Uint8Array(frameBuffer);
		};

		const txxx1 = makeTxxxFrame("LOOPSTART", String(loopStart));
		const txxx2 = makeTxxxFrame("LOOPEND", String(loopEnd));
		const totalTagSize = txxx1.length + txxx2.length;

		const id3Buffer = new ArrayBuffer(10 + totalTagSize);
		const id3U8 = new Uint8Array(id3Buffer);

		id3U8.set(encoder.encode("ID3"), 0);
		id3U8[3] = 3;
		id3U8[4] = 0;
		id3U8[5] = 0;

		let size = totalTagSize;
		id3U8[9] = size & 0x7F; size >>= 7;
		id3U8[8] = size & 0x7F; size >>= 7;
		id3U8[7] = size & 0x7F; size >>= 7;
		id3U8[6] = size & 0x7F;

		id3U8.set(txxx1, 10);
		id3U8.set(txxx2, 10 + txxx1.length);

		return id3Buffer;
	}

	static rebuildWav(chunks) {
		const writeString = (view, offset, str) => {
			for (let i = 0; i < str.length; i++) {
				view.setUint8(offset + i, str.charCodeAt(i));
			}
		};

		let chunkBytes = 0;
		for (const c of chunks) {
			chunkBytes += 8 + c.data.length + (c.data.length % 2);
		}

		const out = new ArrayBuffer(12 + chunkBytes);
		const view = new DataView(out);

		// reconstruct the RIFF and WAVE file
		writeString(view, 0, "RIFF");
		view.setUint32(4, 4 + chunkBytes, true);
		writeString(view, 8, "WAVE");

		let offset = 12;
		for (const chunk of chunks) {
			writeString(view, offset, chunk.id);
			view.setUint32(offset + 4, chunk.data.length, true);
			new Uint8Array(out, offset + 8, chunk.data.length).set(chunk.data);

			offset += 8 + chunk.data.length;
			if (chunk.data.length % 2 === 1) {
				new Uint8Array(out)[offset] = 0;
				offset++;
			}
		}
		return out;
	}

	static downloadWav(buffer, filename) {
		const blob = new Blob([buffer], { type: "audio/wav" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = filename.replace(/\.[^/.]+$/, "") + "_loop.wav";
		a.click();
		URL.revokeObjectURL(url);
	}
}
