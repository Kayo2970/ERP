'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Upload, Trash2, Check, Image as ImageIcon, Loader2 } from 'lucide-react';
import { authHeaders } from '@/lib/local-data';
import {
  EMAIL_IMAGE_MAX_BYTES,
  getEmailImageUrl,
  isAllowedEmailImageType,
  type EmailImage,
  type EmailImageKind,
} from '@/lib/email-images';

type EmailImageWithUrl = EmailImage & { url?: string };

export interface EmailImageInsertOptions {
  align?: 'left' | 'center' | 'right';
  width?: string;
}

export interface EmailImageLibraryProps {
  onSelect?: (img: EmailImage, options?: EmailImageInsertOptions) => void;
  kind?: EmailImageKind;
  allowDelete?: boolean;
  showInsertOptions?: boolean;
  selectedId?: string;
  compact?: boolean;
}

export function EmailImageLibrary({
  onSelect,
  kind,
  allowDelete = true,
  showInsertOptions = false,
  selectedId,
  compact = false,
}: EmailImageLibraryProps) {
  const [images, setImages] = useState<EmailImageWithUrl[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [align, setAlign] = useState<'left' | 'center' | 'right'>('center');
  const [width, setWidth] = useState<string>('100%');
  const fileRef = useRef<HTMLInputElement>(null);

  const loadImages = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = kind ? `?kind=${encodeURIComponent(kind)}` : '';
      const res = await fetch(`/api/email/images${qs}`, {
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to load images.');
      setImages(Array.isArray(data.images) ? data.images : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load images.');
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useEffect(() => {
    loadImages();
  }, [loadImages]);

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (!isAllowedEmailImageType(file.type)) {
      setError('Only PNG, JPG, WebP, or GIF images are allowed.');
      return;
    }
    if (file.size > EMAIL_IMAGE_MAX_BYTES) {
      setError('Image must be smaller than 5 MB.');
      return;
    }

    setUploading(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Could not read file.'));
        reader.readAsDataURL(file);
      });

      const res = await fetch('/api/email/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          name: file.name.replace(/\.[^.]+$/, ''),
          dataUrl,
          kind: kind || 'library',
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Upload failed.');
      await loadImages();
    } catch (err: any) {
      setError(err?.message || 'Upload failed.');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleDelete = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setError(null);
    try {
      const res = await fetch(`/api/email/images?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Delete failed.');
      setImages((prev) => prev.filter((img) => img.id !== id));
    } catch (err: any) {
      setError(err?.message || 'Delete failed.');
    }
  };

  const gridCols = compact ? 'grid-cols-3 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-slate-600">
          <ImageIcon className="h-4 w-4 text-slate-400" />
          <span>{kind ? `${kind.charAt(0).toUpperCase() + kind.slice(1)} Images` : 'Email Image Library'}</span>
        </div>

        <div className="flex items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => handleUpload(e.target.files?.[0])}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            Upload
          </button>
        </div>
      </div>

      {showInsertOptions && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
          <label className="flex items-center gap-1.5 text-slate-600">
            Align
            <select
              value={align}
              onChange={(e) => setAlign(e.target.value as 'left' | 'center' | 'right')}
              className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs"
            >
              <option value="left">Left</option>
              <option value="center">Center</option>
              <option value="right">Right</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-slate-600">
            Width
            <select
              value={width}
              onChange={(e) => setWidth(e.target.value)}
              className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs"
            >
              <option value="100%">Full (100%)</option>
              <option value="480px">480px</option>
              <option value="320px">320px</option>
              <option value="200px">200px</option>
              <option value="auto">Auto</option>
            </select>
          </label>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-6 text-xs text-slate-500">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading images...
        </div>
      ) : images.length === 0 ? (
        <div className="rounded-md border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center text-xs text-slate-500">
          No images uploaded yet.
        </div>
      ) : (
        <div className={`grid gap-2.5 ${gridCols}`}>
          {images.map((img) => {
            const isSelected = selectedId === img.id;
            return (
              <div
                key={img.id}
                onClick={() => onSelect?.(img, showInsertOptions ? { align, width } : undefined)}
                className={`group relative overflow-hidden rounded-md border bg-white transition ${
                  onSelect ? 'cursor-pointer' : ''
                } ${isSelected ? 'border-sky-500 ring-2 ring-sky-200' : 'border-slate-200 hover:border-slate-300'}`}
              >
                <div className={`flex items-center justify-center bg-slate-100 ${compact ? 'h-16' : 'h-24'}`}>
                  <img
                    src={img.url || getEmailImageUrl(img.id)}
                    alt={img.name}
                    className="max-h-full max-w-full object-contain"
                  />
                </div>
                <div className="flex items-center justify-between gap-1 px-2 py-1">
                  <span className="truncate text-[11px] text-slate-700" title={img.name}>
                    {img.name}
                  </span>
                  {allowDelete && (
                    <button
                      type="button"
                      onClick={(e) => handleDelete(e, img.id)}
                      className="rounded p-0.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                      title="Delete image"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {isSelected && (
                  <div className="absolute right-1.5 top-1.5 rounded-full bg-sky-600 p-0.5 text-white shadow">
                    <Check className="h-3 w-3" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default EmailImageLibrary;
