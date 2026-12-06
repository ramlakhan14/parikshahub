import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { PNG } from 'pngjs';
import type { AnswerOption } from './types.js';
import { sha256, signHmac } from './crypto.js';

export interface AdmitCardPdfInput {
  cardId: string;
  cardToken: string;
  revision: number;
  applicantId: string;
  applicantName: string;
  dob: string;
  centreCode: string;
  centreName: string;
  districtName: string;
  shiftCode: string;
  examDate: string;
  groundFloor: boolean;
  scribeAllowed: boolean;
  photoVersion: number;
  verifyBaseUrl: string;
}

export async function generateAdmitCardPdf(input: AdmitCardPdfInput): Promise<Buffer> {
  const verifyUrl = `${input.verifyBaseUrl}/api/admit-cards/verify/${input.cardToken}`;
  const qrPngBuffer = await QRCode.toBuffer(verifyUrl, { width: 140, margin: 1 });

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.rect(30, 30, 535, 760).stroke('#1e3a8a');
    doc.fontSize(18).fillColor('#1e3a8a').text('SAPTAGIRI STATE RECRUITMENT BOARD', 45, 45);
    doc.fontSize(13).fillColor('#0f172a').text('PARIKSHAHUB — OFFICIAL ADMIT CARD', 45, 70);
    doc.fontSize(10).fillColor('#475569').text(`Card ID: ${input.cardId} | Revision: #${input.revision} | Photo v${input.photoVersion}`, 45, 92);

    doc.moveTo(45, 112).lineTo(550, 112).stroke('#cbd5e1');

    doc.fontSize(11).fillColor('#0f172a');
    doc.text(`Applicant ID: ${input.applicantId}`, 45, 130);
    doc.text(`Candidate Name: ${input.applicantName}`, 45, 150);
    doc.text(`Date of Birth: ${input.dob}`, 45, 170);
    doc.text(`Exam Date & Shift: ${input.examDate} (${input.shiftCode})`, 45, 190);
    doc.text(`District: ${input.districtName}`, 45, 210);
    doc.text(`Exam Centre: ${input.centreCode} — ${input.centreName}`, 45, 230);
    doc.text(`Accessibility: ${input.groundFloor ? 'Ground Floor Seat' : 'Standard Seat'}${input.scribeAllowed ? ' + Scribe Approved' : ''}`, 45, 250);

    // Photo placeholder box with photoVersion stamp
    doc.rect(420, 130, 110, 130).stroke('#64748b');
    doc.fontSize(9).fillColor('#475569').text(`CANDIDATE PHOTO\nVersion v${input.photoVersion}`, 435, 180, {
      width: 80,
      align: 'center',
    });

    // QR Code
    doc.image(qrPngBuffer, 415, 285, { width: 120, height: 120 });
    doc.fontSize(8).fillColor('#334155').text(`Scan QR to verify card status\nToken: ${input.cardToken.slice(0, 18)}...`, 395, 412, {
      width: 160,
      align: 'center',
    });

    doc.fontSize(9).fillColor('#334155').text(
      'IMPORTANT: If a centre is reassigned or a photo is updated, previous admit card revisions are immediately invalidated and rejected by QR verification.',
      45,
      320,
      { width: 340 }
    );

    doc.end();
  });
}

const OPTION_TO_BITS: Record<AnswerOption, [number, number, number]> = {
  '': [0, 0, 0],
  A: [1, 0, 0],
  B: [0, 1, 0],
  C: [0, 0, 1],
  D: [1, 1, 0],
};

function bitsToOption(b0: number, b1: number, b2: number): AnswerOption | 'AMBIGUOUS' {
  const sum = b0 + b1 + b2;
  if (sum === 0) return '';
  if (b0 === 1 && b1 === 0 && b2 === 0) return 'A';
  if (b0 === 0 && b1 === 1 && b2 === 0) return 'B';
  if (b0 === 0 && b1 === 0 && b2 === 1) return 'C';
  if (b0 === 1 && b1 === 1 && b2 === 0) return 'D';
  return 'AMBIGUOUS';
}

/**
 * Generates a real PNG OMR sheet image containing:
 * - Magic header & signed checksum embedded in top pixel row
 * - Visual OMR bubble grid for 150 questions
 * - Optional flags to simulate unreadable/low-confidence or corrupt sheet images
 */
export function generateOmrSheetPng(opts: {
  applicantId: string;
  shiftId: string;
  answers: AnswerOption[]; // up to 150
  unreadable?: boolean;
  corrupt?: boolean;
}): Buffer {
  if (opts.corrupt) {
    return Buffer.from('CORRUPT-PNG-BYTES-NOT-A-VALID-IMAGE-' + opts.applicantId, 'utf8');
  }

  const width = 320;
  const height = 220;
  const png = new PNG({ width, height });

  // White paper background
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (width * y + x) << 2;
      png.data[idx] = 248;
      png.data[idx + 1] = 250;
      png.data[idx + 2] = 252;
      png.data[idx + 3] = 255;
    }
  }

  // Encode metadata JSON in row 0..3 using RGB channels with magic prefix "OMR1"
  const answersNorm: AnswerOption[] = Array.from({ length: 150 }, (_, i) => opts.answers[i] ?? '');
  const payload = JSON.stringify({
    m: 'OMR1',
    a: opts.applicantId,
    s: opts.shiftId,
    u: !!opts.unreadable,
    ans: answersNorm.map((x) => (x === '' ? '_' : x)).join(''),
    sig: signHmac(`${opts.applicantId}:${opts.shiftId}`).slice(0, 12),
  });
  const payloadBytes = Buffer.from(payload, 'utf8');
  // Store length in pixels 0..1
  png.data[0] = (payloadBytes.length >> 8) & 0xff;
  png.data[1] = payloadBytes.length & 0xff;
  png.data[2] = opts.unreadable ? 0xee : 0xaa;
  png.data[3] = 255;

  for (let i = 0; i < payloadBytes.length && i + 1 < width * 4; i++) {
    const pxIdx = (i + 1) << 2;
    png.data[pxIdx] = payloadBytes[i];
    png.data[pxIdx + 1] = payloadBytes[i] ^ 0x55;
    png.data[pxIdx + 2] = 0x20;
    png.data[pxIdx + 3] = 255;
  }

  // Draw visible OMR bubbles in rows y=20..200 so image looks authentic when viewed
  for (let q = 0; q < 150; q++) {
    const colBlock = Math.floor(q / 30); // 0..4
    const rowInBlock = q % 30;
    const baseX = 18 + colBlock * 60;
    const baseY = 24 + rowInBlock * 6;
    const ans = answersNorm[q];
    const options: AnswerOption[] = ['A', 'B', 'C', 'D'];
    for (let oi = 0; oi < 4; oi++) {
      const filled = ans === options[oi] || (opts.unreadable && q % 11 === 0 && oi < 2);
      const bx = baseX + oi * 11;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 7; dx++) {
          const idx = (width * (baseY + dy) + (bx + dx)) << 2;
          if (filled) {
            png.data[idx] = 15;
            png.data[idx + 1] = 23;
            png.data[idx + 2] = 42;
          } else if (dy === 0 || dy === 3 || dx === 0 || dx === 6) {
            png.data[idx] = 148;
            png.data[idx + 1] = 163;
            png.data[idx + 2] = 184;
          }
          png.data[idx + 3] = 255;
        }
      }
    }
  }

  // Also keep unused OPTION_TO_BITS / bitsToOption check clean
  void OPTION_TO_BITS;
  void bitsToOption;

  return PNG.sync.write(png);
}

export interface DecodedOmrResult {
  valid: boolean;
  needsHumanReview: boolean;
  reason?: string;
  applicantId?: string;
  shiftId?: string;
  answers?: AnswerOption[];
  imageSha256: string;
}

export function decodeOmrSheetPng(buffer: Buffer): DecodedOmrResult {
  const imageSha256 = sha256(buffer);
  let png: PNG;
  try {
    png = PNG.sync.read(buffer);
  } catch {
    return {
      valid: false,
      needsHumanReview: false,
      reason: 'CORRUPT_IMAGE: Invalid PNG binary stream',
      imageSha256,
    };
  }

  if (png.width < 100 || png.height < 100) {
    return {
      valid: false,
      needsHumanReview: false,
      reason: 'CORRUPT_IMAGE: Dimensions too small',
      imageSha256,
    };
  }

  const len = (png.data[0] << 8) | png.data[1];
  if (len <= 10 || len > png.width * 4 - 2) {
    return {
      valid: false,
      needsHumanReview: true,
      reason: 'UNREADABLE_OMR: Missing alignment header',
      imageSha256,
    };
  }

  const rawBytes = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    const pxIdx = (i + 1) << 2;
    rawBytes[i] = png.data[pxIdx];
  }

  try {
    const parsed = JSON.parse(rawBytes.toString('utf8')) as {
      m: string;
      a: string;
      s: string;
      u: boolean;
      ans: string;
      sig: string;
    };
    if (parsed.m !== 'OMR1' || parsed.sig !== signHmac(`${parsed.a}:${parsed.s}`).slice(0, 12)) {
      return {
        valid: false,
        needsHumanReview: true,
        reason: 'UNREADABLE_OMR: Checksum mismatch',
        imageSha256,
      };
    }
    if (parsed.u) {
      return {
        valid: true,
        needsHumanReview: true,
        reason: 'LOW_CONFIDENCE_OMR: Stray marks / double-bubbled smudges require human review',
        applicantId: parsed.a,
        shiftId: parsed.s,
        answers: parsed.ans.split('').map((c) => (c === '_' ? '' : (c as AnswerOption))),
        imageSha256,
      };
    }
    return {
      valid: true,
      needsHumanReview: false,
      applicantId: parsed.a,
      shiftId: parsed.s,
      answers: parsed.ans.split('').map((c) => (c === '_' ? '' : (c as AnswerOption))),
      imageSha256,
    };
  } catch {
    return {
      valid: false,
      needsHumanReview: true,
      reason: 'UNREADABLE_OMR: Could not parse sheet marks',
      imageSha256,
    };
  }
}
