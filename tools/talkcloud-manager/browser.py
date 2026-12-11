import re
import time
import queue
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlencode, urlsplit
from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

BASE = 'https://talkcloud.kakao.com'

def bounds(rule):
    end = date.fromisoformat(rule['to'])
    mode = rule['mode']
    start = date(2010, 1, 1)
    if mode == 'before':
        end -= timedelta(days=1)
    elif mode == 'day':
        start = end
    elif mode == 'range':
        start = date.fromisoformat(rule['from'])
    elif mode != 'through':
        raise ValueError('날짜 조건을 확인하세요.')
    if start > end or end > date.today():
        raise ValueError('날짜 범위를 확인하세요.')
    return start.isoformat(), end.isoformat()

class Browser:
    def __init__(self, state, cancelled, verification):
        self.state = state
        self.cancelled = cancelled
        self.verification = verification
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.launch(headless=True, args=['--disable-dev-shm-usage'])
        self.context = self.browser.new_context(locale='ko-KR', timezone_id='Asia/Seoul', viewport={'width':1280,'height':900}, accept_downloads=False)
        self.context.route('**/*', lambda route: route.abort() if self.state.get('authenticated') and route.request.resource_type in ('image', 'media') else route.continue_())
        self.page = self.context.new_page()
        self.page.set_default_timeout(12000)
        self.api_headers = {}
        self.page.on('request', self.capture_api_headers)
        self.known = {}
        self.plan = []

    def check(self):
        if self.cancelled.is_set():
            raise ValueError('작업이 중지됐습니다.')

    def close(self):
        try:
            self.context.close()
            self.browser.close()
        finally:
            self.pw.stop()

    def capture_api_headers(self, request):
        url=urlsplit(request.url)
        if url.hostname=='drawer-api.kakao.com' and url.path in ('/chat/list','/v2/mediaFile/list'):
            self.api_headers={key:value for key,value in request.all_headers().items() if key!='cookie'}

    def api(self, path, params):
        if not self.api_headers:
            raise ValueError('카카오 목록 연결을 확인하지 못했습니다. 다시 연결하세요.')
        for attempt in range(3):
            self.check()
            response=None
            delay=1000*(attempt+1)
            try:
                response=self.context.request.get('https://drawer-api.kakao.com'+path+'?'+urlencode(params),headers={key:value for key,value in self.api_headers.items() if key!='cookie'},timeout=30000)
                if response.status in (401,403):
                    self.state.update(authenticated=False,phase='failed')
                    raise ValueError('카카오 연결이 만료됐습니다. QR로 다시 연결하세요.')
                if response.status==429:
                    try: delay=min(60000,max(1000,int(response.headers.get('retry-after','2'))*1000))
                    except ValueError: delay=2000
                elif response.status<500:
                    if not response.ok: raise ValueError('카카오 사진 목록을 불러오지 못했습니다.')
                    return response.json()
            except ValueError:
                raise
            except Exception:
                if attempt==2: raise ValueError('사진 목록 연결이 지연되고 있습니다. 다시 시도하세요.') from None
            finally:
                if response is not None: response.dispose()
            if attempt<2: self.page.wait_for_timeout(delay)
        raise ValueError('카카오 사진 목록 응답이 지연되고 있습니다. 다시 시도하세요.')

    def chats(self):
        data=self.api('/chat/list',{'verticalType':'MEDIA'})
        if not isinstance(data,dict) or data.get('hasMore') is not False or not isinstance(data.get('items'),list):
            raise ValueError('채팅방 목록을 모두 확인하지 못했습니다. 다시 시도하세요.')
        result={}
        for row in data['items']:
            if not isinstance(row,dict) or not isinstance(row.get('hashedChatId'),str) or not isinstance(row.get('chatId'),str) or not row['chatId'] or row['hashedChatId'] in result:
                raise ValueError('채팅방 정보 형식이 변경돼 중단했습니다.')
            if int(row['count'])<0 or int(row['size'])<0:
                raise ValueError('채팅방 파일 수와 용량을 확인하지 못했습니다.')
            result[row['hashedChatId']]=row
        return result

    def login(self):
        self.page.goto('https://accounts.kakao.com/login/?continue=https://talkcloud.kakao.com/#login', wait_until='domcontentloaded')
        self.page.get_by_role('button',name='QR코드 로그인',exact=True).click()
        self.page.wait_for_url('https://accounts.kakao.com/qr_login/**')
        self.page.locator('canvas').wait_for()
        self.state.update(phase='auth', message='카카오 로그인 결과를 확인하고 있습니다.')
        deadline = time.monotonic()+600
        challenge_version=0
        while time.monotonic()<deadline:
            self.check()
            if self.page.url.startswith(BASE+'/') and '/product' not in self.page.url:
                if self.page.get_by_role('link',name='휴지통',exact=True).is_visible():
                    self.state.pop('challenge',None)
                    self.state.pop('challenge_image',None)
                    self.state.update(authenticated=True,phase='ready',message='연결됐습니다. 방 목록을 불러옵니다.')
                    self.rooms(0)
                    return
            body = self.page.locator('body').inner_text()
            if re.search('비밀번호가 일치하지|계정을 찾을 수 없|잘못된 비밀번호',body):
                raise ValueError('카카오 계정 또는 비밀번호를 확인하세요.')
            if self.page.url.startswith('https://accounts.kakao.com/'):
                mode='qr' if '/qr_login/' in self.page.url else 'security' if re.search('보안문자|로봇이 아닙니다|CAPTCHA|아래 문제에 답해',body,re.I) else 'login'
                refresh=self.state.get('challenge',{}).get('mode')!=mode
                try:
                    action=self.verification.get_nowait()
                    action.clear()
                    self.page.wait_for_timeout(700)
                    refresh=True
                except queue.Empty:
                    pass
                if refresh:
                    challenge_version+=1
                    self.state['challenge_image']=self.page.locator('canvas').screenshot() if mode=='qr' and self.page.locator('canvas').is_visible() else self.page.screenshot(style='input[name="password"],input[name="loginId"]{color:transparent!important;caret-color:transparent!important;text-shadow:none!important}')
                    self.state['challenge']={'version':challenge_version,'width':1280,'height':900,'mode':mode}
                if mode=='qr':
                    self.state['message']='카카오톡에서 QR코드를 스캔하고 로그인을 승인해 주세요.'
                elif mode=='security':
                    self.state['message']='아래 카카오 화면에서 보안문제를 직접 풀어 주세요.'
                elif re.search('2단계 인증|카카오톡.*인증|인증 요청',body):
                    self.state['message']='모바일 카카오톡의 인증 요청을 확인해 주세요. 추가 선택이 있으면 아래 화면에서 진행하세요.'
                else:
                    self.state['message']='카카오 로그인 화면이 남아 있습니다. 아래 화면에서 로그인 또는 추가 확인을 진행해 주세요.'
            else:
                self.state.pop('challenge',None)
                self.state.pop('challenge_image',None)
                if re.search('2단계 인증|카카오톡.*인증|인증 요청',body):
                    self.state['message']='모바일 카카오톡에 도착한 인증 요청을 승인해 주세요.'
                else:
                    self.state['message']='톡클라우드 연결을 확인하고 있습니다.'
            self.page.wait_for_timeout(1200)
        raise ValueError('로그인 승인 시간이 만료됐습니다. 다시 연결해 주세요.')

    def room(self, rid):
        self.check()
        if rid not in self.known:
            raise ValueError('현재 계정에서 확인한 방만 선택할 수 있습니다.')
        selected=self.page.locator('a[role="tab"][aria-selected="true"]')
        if self.page.url==BASE+rid and selected.count()==1 and selected.get_attribute('href')==rid and not self.page.get_by_role('button',name=re.compile('개 선택됨 선택 취소')).is_visible():
            self.page.locator('.scroll_talk').evaluate('e=>{e.scrollTop=0}')
            self.page.wait_for_timeout(150)
        else:
            self.page.goto(BASE+rid,wait_until='domcontentloaded',timeout=60000)
        self.page.get_by_role('button',name='파일정보',exact=True).wait_for(timeout=30000)
        self.page.locator('main .txt').filter(has_text=re.compile(r'[\d,]+개의 파일\s*/')).wait_for(timeout=30000)
        selected=self.page.locator('a[role="tab"][aria-selected="true"]')
        if selected.get_attribute('href')!=rid or '/search' in self.page.url:
            raise ValueError('채팅방 선택 확인에 실패했습니다. 삭제하지 않습니다.')

    def rooms(self, offset):
        self.page.goto(BASE+'/photo',wait_until='domcontentloaded',timeout=60000)
        self.page.get_by_role('tablist',name='채팅방 목록').wait_for()
        self.page.wait_for_function("() => [...document.querySelectorAll('a[role=\"tab\"][href^=\"/photo/\"]')].some(e=>e.getAttribute('href')!='/photo/all' && e.textContent.trim()!=='전체')",timeout=30000)
        rows=self.page.locator('a[role="tab"][href^="/photo/"]').evaluate_all("els=>els.map(e=>({id:e.getAttribute('href'),name:e.querySelector('.txt_name')?.textContent.trim()||e.textContent.trim()}))")
        rows=[r for r in rows if re.fullmatch(r'/photo/[a-zA-Z0-9_=-]+',r['id']) and r['id']!='/photo/all' and r['name']!='전체']
        self.known={r['id']:r['name'] for r in rows}
        metadata=self.chats()
        result=[]
        for r in rows[offset:offset+20]:
            self.check()
            row=metadata.get(r['id'].rsplit('/',1)[-1])
            if not row: raise ValueError('현재 계정의 채팅방 정보를 확인하지 못했습니다.')
            amount=float(row['size'])
            for unit in ('B','KB','MB','GB','TB'):
                if amount<1024 or unit=='TB': break
                amount/=1024
            result.append({**r,'size':f'{int(row["count"]):,}개의 파일 / {amount:.1f}{unit}'})
        self.state.update(rooms=result,message='방과 날짜를 선택하세요.')

    def cards(self):
        return self.page.locator('li[data-target="talk"]').evaluate_all("""els=>els.map(e=>({id:e.querySelector('input')?.id,date:e.querySelector('.txt_sub')?.textContent.trim()})).filter(e=>e.id)""")

    def scroll(self):
        box=self.page.locator('.scroll_talk').bounding_box()
        if not box:
            raise ValueError('사진 목록 영역을 확인할 수 없습니다.')
        before=[c['id'] for c in self.cards()]
        top=self.page.locator('.scroll_talk').evaluate('e=>e.scrollTop')
        self.page.mouse.move(box['x']+box['width']/2,box['y']+box['height']/2)
        self.page.mouse.wheel(0,max(100,min(350,int(box['height']/2))))
        self.page.wait_for_timeout(100)
        try:
            self.page.wait_for_function("({ids,top}) => {const current=[...document.querySelectorAll('li[data-target=\"talk\"] input')].map(e=>e.id);return document.querySelector('.scroll_talk').scrollTop!==top||JSON.stringify(current)!==JSON.stringify(ids)}",arg={'ids':before,'top':top},timeout=1200)
        except PlaywrightTimeoutError:
            pass

    def file_count(self):
        match=re.search(r'([\d,]+)개의 파일',self.page.locator('main').inner_text())
        if not match:
            raise ValueError('방의 전체 파일 수를 확인하지 못했습니다.')
        return int(match.group(1).replace(',',''))

    def scan(self, rid, start, end):
        self.check()
        if rid not in self.known:
            raise ValueError('현재 계정에서 확인한 방만 선택할 수 있습니다.')
        room=self.chats().get(rid.rsplit('/',1)[-1])
        if not room: raise ValueError('현재 계정의 채팅방 정보를 확인하지 못했습니다.')
        total=int(room['count'])
        params={'chatId':room['chatId'],'verticalType':'MEDIA','fetchCount':'100','joined':str(room.get('joined',True)).lower(),'direction':'DESC'}
        found={}
        seen=set()
        while True:
            self.check()
            data=self.api('/v2/mediaFile/list',params)
            if not isinstance(data,dict) or not isinstance(data.get('items'),list) or type(data.get('hasMore')) is not bool:
                raise ValueError('사진 목록 정보 형식이 변경돼 중단했습니다.')
            before=len(seen)
            for item in data['items']:
                if not isinstance(item,dict) or not isinstance(item.get('id'),str) or not re.fullmatch(r'[0-9a-f]{24}',item['id']) or item.get('hashedChatId')!=rid.rsplit('/',1)[-1]:
                    raise ValueError('조회한 사진의 채팅방을 확인하지 못해 중단했습니다.')
                try: day=datetime.fromtimestamp(int(item['createdAt'])/1000,timezone(timedelta(hours=9))).date().isoformat()
                except (KeyError,TypeError,ValueError,OverflowError,OSError): raise ValueError('파일 날짜를 확인할 수 없어 중단했습니다.') from None
                seen.add(item['id'])
                if start<=day<=end:
                    found[item['id']]=day
            self.state.update(message=f'{self.known[rid]} · 목록 확인 {len(seen):,}/{max(total,len(seen)):,}개 · 대상 {len(found):,}개')
            if not data['hasMore']:
                if len(seen)<total: raise ValueError('방의 전체 파일 수와 조회 결과가 달라 중단했습니다. 다시 시도하세요.')
                return found
            cursor=str(data['items'][-1].get('drawerId','')) if data['items'] else ''
            if len(seen)==before or not cursor.isdigit() or cursor==params.get('offset'):
                raise ValueError('다음 사진 목록을 확인하지 못해 중단했습니다.')
            params['offset']=cursor

    def preview(self, rules):
        self.plan=[]
        self.state.pop('preview',None)
        if not rules or len(rules)>20:
            raise ValueError('한 번에 1~20개 방을 선택하세요.')
        if len({r['id'] for r in rules})!=len(rules):
            raise ValueError('중복 방 선택입니다.')
        for r in rules:
            start,end=bounds(r)
            if r['id'] not in self.known:
                raise ValueError('현재 계정에서 확인한 방만 선택할 수 있습니다.')
            self.plan.append({'id':r['id'],'start':start,'end':end})

    def delete(self):
        if not self.plan:
            raise ValueError('삭제할 방과 날짜를 선택하세요.')
        deleted=0
        for room_index,r in enumerate(self.plan,1):
            remaining=self.scan(r['id'],r['start'],r['end'])
            if not remaining:
                continue
            self.room(r['id'])
            restarted=False
            while remaining:
                self.check()
                selected=[]
                batch_top=None
                seen=set()
                progressed=time.monotonic()
                while len(selected)<500:
                    self.check()
                    cards=self.cards()
                    before=(len(seen),len(selected))
                    for c in cards:
                        seen.add(c['id'])
                        if c['id'] not in remaining or c['id'] in selected:
                            continue
                        m=re.fullmatch(r'(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})',c['date'] or '')
                        if not m or date(*map(int,m.groups())).isoformat()!=remaining[c['id']]:
                            raise ValueError('조회한 파일 정보가 변경돼 중단했습니다.')
                        card=self.page.locator('li[data-target="talk"]').filter(has=self.page.locator('input[id="'+c['id']+'"]'))
                        box=card.bounding_box()
                        gallery=self.page.locator('.scroll_talk').bounding_box()
                        if not box or not gallery or not gallery['y']+24<=box['y']+18<min(890,gallery['y']+gallery['height']):
                            continue
                        self.page.mouse.move(box['x']+18,box['y']+18)
                        point=card.locator('label').evaluate("e=>{const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);return r.width&&r.height&&e.contains(hit)?{x,y}:null}")
                        if not point:
                            continue
                        self.page.mouse.click(point['x'],point['y'])
                        if not card.locator('input').is_checked():
                            raise ValueError('파일 선택을 확인하지 못해 중단했습니다.')
                        if batch_top is None:
                            batch_top=self.page.locator('.scroll_talk').evaluate('e=>Math.max(0,e.scrollTop-e.clientHeight)')
                        selected.append(c['id'])
                        if len(selected)>=500:
                            break
                    if (len(seen),len(selected))!=before:
                        progressed=time.monotonic()
                    if len(selected)>=500 or len(selected)==len(remaining):
                        break
                    bottom=self.page.locator('.scroll_talk').evaluate('e=>e.scrollTop+e.clientHeight>=e.scrollHeight-2')
                    if bottom and selected and time.monotonic()-progressed>3:
                        break
                    if time.monotonic()-progressed>60:
                        if bottom:
                            break
                        raise ValueError(f'파일 선택이 60초간 진행되지 않아 중단했습니다. 확인된 이동: {deleted:,}개')
                    self.state.update(message=f'방 {room_index}/{len(self.plan)} · {self.known[r["id"]]} · 선택 {len(selected):,}개 / 남은 대상 {len(remaining):,}개 · 이동 완료 {deleted:,}개')
                    self.scroll()
                if not selected:
                    if not restarted:
                        self.room(r['id'])
                        restarted=True
                        continue
                    raise ValueError(f'조회한 파일을 다시 찾지 못해 중단했습니다. 확인된 이동: {deleted:,}개')
                label=self.page.get_by_role('button',name=re.compile('개 선택됨 선택 취소')).inner_text()
                if int(re.search(r'[\d,]+',label).group().replace(',',''))!=len(selected):
                    raise ValueError('선택 수가 일치하지 않아 삭제하지 않습니다.')
                if self.page.locator('a[role="tab"][aria-selected="true"]').get_attribute('href')!=r['id']:
                    raise ValueError('채팅방이 바뀌어 삭제하지 않습니다.')
                expected=self.file_count()-len(selected)
                self.check()
                self.page.get_by_role('link',name='삭제하기',exact=True).click()
                self.page.get_by_text('선택한 파일을 휴지통으로 이동하시겠습니까?',exact=False).wait_for()
                self.check()
                self.page.get_by_role('button',name='확인',exact=True).click()
                self.page.get_by_role('button',name=re.compile('개 선택됨 선택 취소')).wait_for(state='hidden',timeout=60000)
                try:
                    self.page.wait_for_function("({expected,ids})=>{const text=document.querySelector('main')?.innerText||'',m=text.match(/([\\d,]+)개의 파일/);return m&&Number(m[1].replaceAll(',',''))===expected&&!ids.some(id=>document.getElementById(id))}",arg={'expected':expected,'ids':selected},timeout=20000)
                except PlaywrightTimeoutError:
                    present=self.scan(r['id'],'0001-01-01','9999-12-31')
                    if set(present).intersection(selected):
                        raise ValueError(f'일부 파일의 삭제를 확인하지 못해 중단했습니다. 이전 확인 완료: {deleted:,}개')
                for fid in selected:
                    remaining.pop(fid)
                deleted+=len(selected)
                restarted=False
                self.state.update(message=f'방 {room_index}/{len(self.plan)} · 사진·동영상 {deleted:,}개 휴지통 이동 확인 완료')
                if remaining:
                    self.page.locator('.scroll_talk').evaluate('(e,top)=>{e.scrollTop=Math.min(top,e.scrollHeight-e.clientHeight)}',batch_top)
                    self.page.wait_for_timeout(150)
        self.plan=[]
        self.state.pop('preview',None)
        self.state.update(message=f'완료 · 사진·동영상 {deleted:,}개를 휴지통으로 이동했습니다.')

    def trash(self):
        self.page.goto(BASE+'/trashcan',wait_until='domcontentloaded')
        self.page.locator('main').wait_for()
        try:
            self.page.wait_for_load_state('networkidle',timeout=10000)
        except PlaywrightTimeoutError:
            pass
        text=self.page.locator('main').inner_text()
        size=re.search(r'/\s*([\d.]+\s*[KMGT]?B)',text)
        self.state.update(trash=size.group(1) if size else '비어 있거나 용량 확인 불가')

    def empty_trash(self):
        self.trash()
        self.check()
        self.page.get_by_role('button',name='휴지통 비우기',exact=True).click()
        self.page.get_by_text('휴지통에 있는 모든 항목을 삭제하시겠습니까?',exact=True).wait_for()
        self.check()
        self.page.get_by_role('button',name='확인',exact=True).click()
        self.page.wait_for_timeout(1000)
        self.trash()
        self.state.update(message='휴지통 비우기 요청을 처리했습니다. 표시된 잔여 용량을 확인하세요.')
