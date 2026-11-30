import { useEffect, useRef, useState } from 'react';
import { validateDocumentFile } from '../domain/driver-documents';
import { prepareVisionImage, readImageWithoutCrop } from '../domain/one-top-images';
import { oneDriveCall, oneDriveDocuments } from '../lib/onedrive';

export function DriverVehicleYear({ driverId, vehicleYear, revision, yearEditable, hasRegistration, onSaved, onConflict }: {
  driverId: string;
  vehicleYear: number | null;
  revision: number;
  yearEditable: boolean;
  hasRegistration: boolean;
  onSaved: (year: number | null, revision: number) => void;
  onConflict: () => Promise<void>;
}) {
  const savedYear = vehicleYear === null ? '' : String(vehicleYear);
  const [year, setYear] = useState(savedYear);
  const [yearBusy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const active = useRef(true), pending = useRef(false);
  const draftSource = useRef<'saved' | 'manual' | 'ocr'>('saved');
  const request = useRef<{ year: number | null; revision: number; id: string } | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (draftSource.current === 'saved') setYear(savedYear);
  }, [savedYear]);

  async function run(message: string, work: () => Promise<void>) {
    if (!yearEditable || pending.current) return;
    pending.current = true; setBusy(true); setStatus(message);
    try { await work(); }
    catch (error) {
      if (!active.current) return;
      setStatus(error instanceof Error ? error.message : '처리하지 못했습니다.');
    }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }

  function read(source: () => Promise<File>) {
    return run('등록증 판독 중…', async () => {
      if (draftSource.current === 'ocr') {
        draftSource.current = 'saved';
        setYear(savedYear);
      }
      const file = await source();
      validateDocumentFile(file);
      const encoded = await prepareVisionImage(await readImageWithoutCrop(file));
      if (!active.current) return;
      const result = await oneDriveCall<{ vehicleYear: number | null }>(
        'driver-registration-ocr', { driverId, mediaType: 'image/jpeg', data: encoded.split(',')[1] }, false, 65_000,
      );
      if (!active.current) return;
      if (result.vehicleYear === null) {
        setStatus('등록증에서 연식을 읽지 못했습니다. 사진을 다시 선택하거나 직접 입력해 주세요.');
        return;
      }
      if (!Number.isInteger(result.vehicleYear) || result.vehicleYear < 1900 || result.vehicleYear > 2100)
        throw new Error('판독 결과를 확인하지 못했습니다.');
      draftSource.current = 'ocr';
      setYear(String(result.vehicleYear));
      setStatus('등록증과 연식이 맞는지 확인한 뒤 저장하세요.');
    });
  }

  function readSaved() {
    return read(async () => {
      const records = (await oneDriveDocuments.list(driverId)).filter(row => row.document_type === 'vehicle_registration');
      if (records.length !== 1) throw new Error('판독할 등록증 사진 한 장을 직접 선택해 주세요.');
      const row = records[0];
      const blob = await oneDriveDocuments.download(driverId, 'vehicle_registration', row.request_id || row.uploaded_at, row.id);
      return new File([blob], 'vehicle-registration', { type: blob.type });
    });
  }

  async function refreshAfterConflict() {
    await onConflict();
    if (!active.current) return;
    setNeedsRefresh(false);
    setStatus('다른 곳에서 기사 정보가 바뀌었습니다. 저장된 연식과 입력값을 비교한 후 다시 저장해 주세요.');
  }

  function save() {
    if (needsRefresh) return;
    const value = year === '' ? null : Number(year);
    if (value !== null && (!/^\d{4}$/.test(year) || value < 1900 || value > 2100)) {
      setStatus('차량 연식을 네 자리로 입력해 주세요.');
      return;
    }
    return run('차량 연식 저장 중…', async () => {
      if (request.current?.year !== value || request.current.revision !== revision)
        request.current = { year: value, revision, id: crypto.randomUUID() };
      let result: { vehicleYear: number | null; revision: number };
      try {
        result = await oneDriveCall(
          'driver-vehicle-year', { driverId, vehicleYear: value, revision, requestId: request.current.id }, false, 30_000,
        );
      } catch (error) {
        if ((error as { status?: number })?.status !== 409) throw error;
        if (!active.current) return;
        setNeedsRefresh(true);
        setStatus('현재 저장된 연식을 불러오는 중…');
        await refreshAfterConflict();
        return;
      }
      if (!Number.isSafeInteger(result.revision) || result.vehicleYear !== value)
        throw new Error('저장 결과를 확인하지 못했습니다. 목록을 다시 읽어 주세요.');
      onSaved(value, result.revision);
      if (!active.current) return;
      draftSource.current = 'saved';
      setStatus('차량 연식을 저장했습니다.');
    });
  }

  return <section className="p-4 border-t border-zinc-700 space-y-2" aria-label="차량 연식">
    <label className="app-label" htmlFor="f-vehicle-model-year">차량 연식</label>
    {yearEditable ? <>
      <div className="flex flex-wrap gap-2 items-end">
        <input id="f-vehicle-model-year" className="app-input w-28" inputMode="numeric" maxLength={4} placeholder="예: 2021"
          value={year} disabled={!yearEditable || yearBusy} aria-describedby="vehicle-year-help" onChange={event => {
            draftSource.current = 'manual'; setYear(event.target.value); setStatus('');
          }} />
        <button type="button" className="btn btn-primary" disabled={yearBusy || needsRefresh || year === savedYear}
          onClick={() => void save()}>차량 연식 저장</button>
      </div>
      <p className="text-xs text-zinc-400">저장된 연식 {savedYear || '미등록'}</p>
      {needsRefresh && <button type="button" className="btn btn-ghost" disabled={yearBusy}
        onClick={() => void run('현재 저장된 연식을 불러오는 중…', refreshAfterConflict)}>저장된 연식 다시 읽기</button>}
      <label className="app-label" htmlFor="f-vehicle-registration-ocr">차량등록증 OCR</label>
      <input id="f-vehicle-registration-ocr" type="file" className="app-input" accept="image/jpeg,image/png,image/webp"
        disabled={!yearEditable || yearBusy} onChange={event => {
          const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
          if (file) void read(async () => file);
        }} />
      {hasRegistration && <button type="button" className="btn btn-ghost" disabled={yearBusy}
        onClick={() => void readSaved()}>저장된 등록증 판독</button>}
      <p id="vehicle-year-help" className="text-xs text-zinc-400">설정의 기본 API로 사진을 판독합니다. 결과를 확인해야 저장되며 선택한 사진은 새로 보관하지 않습니다.</p>
      <p className="text-xs text-zinc-300" role="status" aria-live="polite">{status}</p>
    </> : <output id="f-vehicle-model-year">{vehicleYear ?? '미등록'}</output>}
  </section>;
}
