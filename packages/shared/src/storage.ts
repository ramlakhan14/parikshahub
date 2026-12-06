import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { mkdir, writeFile, readFile, access } from 'fs/promises';
import { join, dirname } from 'path';

export interface ObjectStoreAdapter {
  putObject(key: string, body: Buffer, contentType?: string): Promise<void>;
  getObject(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
}

export class S3ObjectStoreAdapter implements ObjectStoreAdapter {
  private s3: S3Client;
  private bucket: string;
  private bucketEnsured = false;

  constructor(opts: { endpoint: string; accessKey: string; secretKey: string; bucket: string; region?: string }) {
    this.bucket = opts.bucket;
    this.s3 = new S3Client({
      endpoint: opts.endpoint,
      region: opts.region || 'ap-south-1',
      credentials: {
        accessKeyId: opts.accessKey,
        secretAccessKey: opts.secretKey,
      },
      forcePathStyle: true,
    });
  }

  private async ensureBucket(): Promise<void> {
    if (this.bucketEnsured) return;
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch {
        // Ignore if concurrently created
      }
    }
    this.bucketEnsured = true;
  }

  async putObject(key: string, body: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    await this.ensureBucket();
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      })
    );
  }

  async getObject(key: string): Promise<Buffer> {
    await this.ensureBucket();
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!res.Body) throw new Error(`Empty object body for ${key}`);
    const bytes = await res.Body.transformToByteArray();
    return Buffer.from(bytes);
  }

  async exists(key: string): Promise<boolean> {
    await this.ensureBucket();
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
}

export class LocalFsObjectStoreAdapter implements ObjectStoreAdapter {
  private baseDir: string;

  constructor(baseDir = './data/object-store') {
    this.baseDir = baseDir;
  }

  private resolveKey(key: string): string {
    const sanitized = key.replace(/\.\./g, '').replace(/^\/+/, '');
    return join(this.baseDir, sanitized);
  }

  async putObject(key: string, body: Buffer): Promise<void> {
    const full = this.resolveKey(key);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body);
  }

  async getObject(key: string): Promise<Buffer> {
    return readFile(this.resolveKey(key));
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.resolveKey(key));
      return true;
    } catch {
      return false;
    }
  }
}

export function createObjectStoreAdapter(): ObjectStoreAdapter {
  const endpoint = process.env.S3_ENDPOINT;
  if (!endpoint || process.env.RUNTIME_MODE === 'local') {
    return new LocalFsObjectStoreAdapter(process.env.LOCAL_OBJECT_DIR || './data/object-store');
  }
  return new S3ObjectStoreAdapter({
    endpoint,
    accessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.S3_SECRET_KEY || 'minioadmin',
    bucket: process.env.S3_BUCKET || 'parikshahub',
  });
}
