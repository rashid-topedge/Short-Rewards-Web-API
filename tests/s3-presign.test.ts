import { describe, expect, it } from "vitest";
import { presignS3Url } from "@/lib/s3Presign";

const base = {
  endpoint: "https://examplebucket.s3.amazonaws.com",
  path: "/test.txt",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  expiresSeconds: 86400,
  now: new Date("2013-05-24T00:00:00Z"),
};

describe("presigned S3 links", () => {
  it("matches AWS's published SigV4 example", () => {
    const url = new URL(presignS3Url({ ...base, method: "GET" }));
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Signature")).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("signs the upload's type and size when asked", () => {
    const plain = new URL(presignS3Url({ ...base, method: "PUT" }));
    const signed = new URL(
      presignS3Url({ ...base, method: "PUT", headers: { "Content-Type": "video/mp4", "content-length": "1000" } })
    );
    expect(signed.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(signed.searchParams.get("X-Amz-Signature")).not.toBe(plain.searchParams.get("X-Amz-Signature"));
    const bigger = new URL(
      presignS3Url({ ...base, method: "PUT", headers: { "content-type": "video/mp4", "content-length": "1001" } })
    );
    expect(bigger.searchParams.get("X-Amz-Signature")).not.toBe(signed.searchParams.get("X-Amz-Signature"));
  });
});
