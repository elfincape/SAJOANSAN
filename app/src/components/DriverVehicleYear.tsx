import { useEffect, useRef, useState } from 'react';
import { validateDocumentFile } from '../domain/driver-documents';
import { prepareVisionImage, readImageWithoutCrop } from '../domain/one-top-images';
import { oneDriveCall, oneDriveDocuments } from '../lib/onedrive';
import { updateCatalog } from '../lib/catalog-scope';
import type { Driver } from '../lib/drivers';

interface YearEvidence { year: number; source: string }
interface RegistrationYears { modelYear: YearEvidence | null; manufactureYear: YearEvidence | null }
const manufactureSource = '⑤ 형식 및 제작연월';

export function DriverVehicleYear({ driverId, vehicleYear, manufactureYear, updatedAt, yearEditable, hasRegistration, onSaved, onConflict }: {
  driverId: string;
  vehicleYear: number | null;
  manufactureYear: number | null;
  updatedAt: string;
  yearEditable: boolean;
  hasRegistration: boolean;
  onSaved: (modelYear: number | null, manufactureYear: number | null, updatedAt: string) => void;
  onConflict: () => Promise<void>;
}) {
  const savedYear = String(vehicleYear ?? manufactureYear ?? '');
  const savedIsManufacture = vehicleYear === null && manufactureYear !== null;
  const savedLabel = savedIsManufacture ? `${savedYear}년 (제작연도 · ${manufactureSource})` : savedYear || '미등록';
  const [year, setYear] = useState(savedYear);
  const [draftIsManufacture, setDraftIsManufacture] = useState(savedIsManufacture);
  const [yearBusy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [suggestion, setSuggestion] = useState<(YearEvidence & { isManufacture: boolean }) | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const active = useRef(true), pending = useRef(false);
  const draftSource = useRef<'saved' | 'manual' | 'ocr'>('saved');
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (draftSource.current === 'saved') {
      setYear(savedYear);
      setDraftIsManufacture(savedIsManufacture);
    }
  }, [savedYear, savedIsManufacture]);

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
      setSuggestion(null);
      if (draftSource.current === 'ocr') {
        draftSource.current = 'saved';
        setYear(savedYear);
        setDraftIsManufacture(savedIsManufacture);
      }
      const file = await source();
      validateDocumentFile(file);
      const encoded = await prepareVisionImage(await readImageWithoutCrop(file));
      if (!active.current) return;
      const result = await oneDriveCall<RegistrationYears>(
        'driver-registration-ocr', { driverId, mediaType: 'image/jpeg', data: encoded.split(',')[1] }, false, 65_000,
      );
      if (!active.current) return;
      if (result.modelYear === undefined || result.manufactureYear === undefined)
        throw new Error('판독 결과를 확인하지 못했습니다.');
      const evidence = result.modelYear ?? result.manufactureYear;
      if (evidence && (!Number.isInteger(evidence.year) || evidence.year < 1900 || evidence.year > 2100))
        throw new Error('판독 결과를 확인하지 못했습니다.');
      setSuggestion(evidence && { ...evidence, isManufacture: result.modelYear === null });
      setStatus(evidence
        ? '판독한 값과 출처를 등록증에서 확인해 주세요.'
        : '등록증에서 연식을 읽지 못했습니다. 연도를 직접 입력해 주세요.');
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
      const modelYear = draftIsManufacture ? null : value;
      const manufactureYear = draftIsManufacture ? value : null;
      const { data, error } = await updateCatalog<Driver>('drivers', driverId, {
        vehicle_model_year: modelYear, vehicle_manufacture_year: manufactureYear,
      }, updatedAt);
      if (error?.code === '40001') {
        if (!active.current) return;
        setNeedsRefresh(true);
        setStatus('현재 저장된 연식을 불러오는 중…');
        await refreshAfterConflict();
        return;
      }
      if (error?.code === '42501') throw new Error('이 기사 정보를 수정할 권한이 없습니다.');
      if (error || !data?.updated_at || data.vehicle_model_year !== modelYear || data.vehicle_manufacture_year !== manufactureYear)
        throw new Error('저장 결과를 확인하지 못했습니다. 다시 시도해 주세요.');
      onSaved(modelYear, manufactureYear, data.updated_at);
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
            draftSource.current = 'manual'; setYear(event.target.value); setDraftIsManufacture(false); setStatus('');
          }} />
        <button type="button" className="btn btn-primary" disabled={yearBusy || needsRefresh || (year === savedYear && draftIsManufacture === savedIsManufacture)}
          onClick={() => void save()}>차량 연식 저장</button>
      </div>
      {draftIsManufacture && <p className="text-xs text-zinc-300">입력 출처 · {manufactureSource}</p>}
      <p className="text-xs text-zinc-400">저장된 연식 {savedLabel}</p>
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
      {suggestion && <div className="text-xs text-zinc-300 space-y-1">
        <p>{suggestion.isManufacture ? '제작연도' : '명시된 모델연도'} {suggestion.year}년 · {suggestion.isManufacture ? manufactureSource : suggestion.source}</p>
        <button type="button" className="btn btn-ghost" disabled={yearBusy}
          onClick={() => {
            draftSource.current = 'ocr';
            setYear(String(suggestion.year));
            setDraftIsManufacture(suggestion.isManufacture);
            setStatus('입력한 연도와 출처를 확인한 뒤 저장하세요.');
          }}>{suggestion.isManufacture ? '이 제작연도 입력' : '이 모델연도 입력'}</button>
      </div>}
      <p id="vehicle-year-help" className="text-xs text-zinc-400">설정의 기본 API로 사진을 판독합니다. 결과를 확인해야 저장되며 선택한 사진은 새로 보관하지 않습니다.</p>
      <p className="text-xs text-zinc-300" role="status" aria-live="polite">{status}</p>
    </> : <output id="f-vehicle-model-year">{savedLabel}</output>}
  </section>;
}
