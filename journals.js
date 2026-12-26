// Startup-only journal lookup. Column reads are cache-only. Only the separate opt-in abbreviation task writes journal items.
var AstroJournals = {
  items: new Map(), journals: new Map(), pending: new Map(), columns: [],
  queue: Promise.resolve(), writes: Promise.resolve(), next: 0,
  key(item) { return item.libraryID + ':' + item.key; },
  waiting:new Map(), failures:new Map(), observers:[], closed:false, draining:false,
  enabled() {
    return !this.closed && !!Zotero.Prefs && Zotero.Prefs.get('extensions.zotnasaads.autoMetrics',true)!==false
      && !!(Zotero.Prefs.get('extensions.zotnasaads.easyScholarKey',true)||'').trim();
  },
  fresh(entry) {
    return !!entry && Date.now()-entry.time < (Object.keys(entry.values).length?86400000:3600000);
  },
  journalFor(item,saved) {
    if (!item?.getField || item.isRegularItem?.()===false) return '';
    const type=Zotero.ItemTypes.getName?.(item.itemTypeID);
    if (type && !['journalArticle','magazineArticle','preprint'].includes(type)) return '';
    const title=type==='preprint'?'':item.getField('publicationTitle')||item.getField('journalAbbreviation');
    if (title && /arxiv|e-prints|preprint/i.test(title)) return '';
    return this.normalize(title||saved?.journal||'');
  },
  metric(item,field,saved) {
    const journal=this.journalFor(item,saved).toLowerCase();
    return this.journals.get(journal)?.values?.[field] || (this.waiting.has(journal)?'…':'');
  },
  hasMetrics(journal) {
    const v=this.journals.get(journal)?.values;
    return v && !!(v.jcr||v.cas||v.small||v.pku||v.impact);
  },
  scheduleScan(delay=1800) {
    const epoch=this.epoch;
    if(!this.enabled()) return;
    Zotero.Promise.delay(delay).then(async()=>{
      if(this.closed || epoch!==this.epoch || !this.enabled()) return;
      const libraries=[Zotero.Libraries.userLibraryID];
      if(Zotero.Prefs.get('extensions.zotnasaads.autoMetricsGroups',true)===true) {
        for(const lib of Zotero.Libraries.getAll()) if(lib.libraryType==='group') libraries.push(lib.libraryID);
      }
      this.scanning=true;
      const names=new Map();
      for(const libraryID of libraries) {
        if(this.closed||epoch!==this.epoch) return;
        try {
          const ids=await Zotero.Items.getAll(libraryID,true,false,true);
          for(let i=0;i<ids.length;i+=200) {
            if(this.closed||epoch!==this.epoch) return;
            const batch=await Zotero.Items.getAsync(ids.slice(i,i+200));
            for(const item of batch) {
              try {
                const name=this.journalFor(item,this.items.get(this.key(item)));
                const journal=name.toLowerCase();
                if(name && !this.hasMetrics(journal) && !this.attempted.has(journal)) names.set(journal,name);
              } catch (_) {}
            }
            await Zotero.Promise.delay(10);
          }
        } catch (_) { this.lastError='Could not read a library'; }
      }
      if(this.closed||epoch!==this.epoch||!this.enabled()) return;
      this.scanning=false;
      for(const [k,v] of names) if(!this.hasMetrics(k)) this.waiting.set(k,v);
      this.repaint();
      if(this.waiting.size&&!this.draining) this.drain();
    }).catch(()=>{this.scanning=false;this.lastError='Startup scan failed';});
  },
  attempted:new Set(),
  async drain() {
    this.draining=true;
    try {
      await Zotero.Promise.delay(150);
      while(this.waiting.size && this.enabled() && !this.paused) {
        const [journal,name]=this.waiting.entries().next().value;
        const generation=this.epoch;
        if(this.hasMetrics(journal)) { this.waiting.delete(journal); continue; }
        this.attempted.add(journal);
        const result=await this.lookup(name,true);
        if(this.closed) return;
        if(generation!==this.epoch) continue;
        this.waiting.delete(journal);
        if(!this.fresh(this.journals.get(journal))) {
          this.failures.set(journal,{until:Date.now()+300000});
          this.lastError=result.note;
          if(/Invalid easyScholar key|HTTP (401|403|429)/.test(result.note)) {
            this.paused=true;
            this.waiting.clear();
          }
        } else {
          this.failures.delete(journal);
          this.lastError='';
        }
        if(!this.waiting.size || Date.now()-(this.lastFlush||0)>1500) {
          this.lastFlush=Date.now();
          await this.flush();
        }
      }
    } catch (_) { this.lastError='Journal lookup failed'; this.paused=true; this.waiting.clear(); }
    finally { this.draining=false; }
  },
  repaint() {
    if(this.closed) return;
    let fallback=false;
    for(const win of Zotero.getMainWindows?.()||[]) {
      const view=win.ZoteroPane?.itemsView;
      if(!view) continue;
      try {
        if(view.invalidateRowCache) view.invalidateRowCache(true);
        else if(view._rowCache) view._rowCache={};
        else {fallback=true;continue;}
        view.tree.invalidate();
      } catch (_) {fallback=true;}
    }
    if(fallback) Zotero.ItemTreeManager.refreshColumns?.();
  },
  epoch:0,
  abbrRun:0, abbrMessage:'Off',
  async shortenItem(item) {
    if(!item || item.itemTypeID!==Zotero.ItemTypes.getID('journalArticle') || item.deleted ||
       item.isEditable?.()===false || item.hasChanged?.()) return false;
    const old=item.getField('journalAbbreviation');
    const title=item.getField('publicationTitle');
    if(/arxiv|preprint|e-prints/i.test(title)) return false;
    const abbr=this.shortName(title,old);
    if(!abbr || abbr===old) return false;
    item.setField('journalAbbreviation',abbr);
    try { await item.saveTx({skipSelect:true}); }
    catch(e) { item.setField('journalAbbreviation',old); throw e; }
    return true;
  },
  watchShortNames() {
    const pref='extensions.zotnasaads.autoShortNames';
    const start=(reset)=>{
      const run=++this.abbrRun;
      if(!Zotero.Prefs?.get(pref,true)) { this.abbrMessage='Off'; return; }
      this.abbrMessage='Checking for new articles…';
      this.abbrWork=Promise.resolve(this.abbrWork).then(async()=>{
        if(!reset) await Zotero.Promise.delay(2500);
        if(this.closed||run!==this.abbrRun) return;
        await this.scanShortNames(run,reset);
      }).catch(()=>{ this.abbrMessage='Check failed. Unprocessed articles will be retried at next startup.'; });
    };
    try { this.observers.push(Zotero.Prefs.registerObserver(pref,()=>start(true),true)); } catch (_) {}
    start(false);
    Zotero.AstroZoteroShortStatus=()=>this.abbrMessage;
  },
  async scanShortNames(run,reset) {
    const active=()=>!this.closed && run===this.abbrRun;
    const lib=Zotero.Libraries.userLibraryID;
    const path=Zotero.DataDirectory.dir+'/astrozotero-shortnames-v1-'+lib+'.txt';
    let previous=null;
    if(!reset) {
      try {
        const text=await Zotero.File.getContentsAsync(path);
        if(/^AZ1\n(?:[A-Z0-9]{8}\n)*$/.test(text)) previous=text;
      } catch (_) {}
    }
    // Track stable Zotero keys, not timestamps (sync can import older papers).
    const seen=new Set(previous?previous.slice(4).split('\n'):[]);
    const keys=['AZ1'];
    let cursor=0,changed=0,failed=0,added=0;
    while(active()) {
      const rows=await Zotero.DB.queryAsync(
        'SELECT itemID, key AS itemKey FROM items WHERE libraryID=? AND itemTypeID=? AND itemID>? AND itemID NOT IN (SELECT itemID FROM deletedItems) ORDER BY itemID LIMIT 500',
        [lib,Zotero.ItemTypes.getID('journalArticle'),cursor]);
      for(const row of rows) {
        if(!active()) return;
        cursor=Number(row.itemID);
        const key=row.itemKey;
        if(previous!==null && !seen.has(key)) {
          added++;
          try {
            const item=await Zotero.Items.getAsync(cursor);
            if(!active()) return;
            if(!item || item.key!==key || item.libraryID!==lib || item.hasChanged?.()) { failed++; continue; }
            if(await this.shortenItem(item)) changed++;
          } catch (_) { failed++; continue; }
        }
        keys.push(key);
      }
      if(rows.length<500) break;
      await Zotero.Promise.delay(15);
    }
    if(!active()) return;
    const next=keys.join('\n')+'\n';
    if(previous!==next) await Zotero.File.putContentsAsync(path,next);
    this.abbrMessage=previous===null?'Recorded '+(keys.length-1)+' existing articles. No changes made.':
      'New '+added+' · Updated '+changed+' · Pending retry '+failed;
    if(changed) this.repaint();
  },
  watch() {
    const changed=()=>{
      const epoch=++this.epoch;
      this.waiting.clear(); this.attempted.clear(); this.scanning=false; this.failures.clear(); this.paused=false; this.lastError='';
      this.scheduleScan(1800);
      Zotero.Promise.delay(800).then(()=>{if(this.epoch===epoch) this.repaint();});
    };
    for(const pref of ['autoMetrics','autoMetricsGroups','easyScholarKey']) {
      try {
        const token=Zotero.Prefs.registerObserver('extensions.zotnasaads.'+pref,changed,true);
        this.observers.push(token);
      } catch (_) {}
    }
  },
  async init(pluginID) {
    try {
      this.path = Zotero.DataDirectory.dir + '/astrozotero-journals-v1.json';
      const file = JSON.parse(await Zotero.File.getContentsAsync(this.path));
      this.items = new Map(file.items);
      this.journals = new Map(file.journals);
    } catch (_) {}
    this.watch();
    this.watchShortNames();
    this.scheduleScan();
    Zotero.AstroZoteroColumnStatus = () => 'Columns: ' + this.columns.length + '/8 · ' +
      (this.lastError || (this.scanning?'Scanning…':'') || (this.enabled() ? 'Auto · queued: '+this.waiting.size+' · cached: '+this.journals.size : 'Auto off or no key'));
    Zotero.AstroZoteroTestJournal = async key => {
      if (!key) return 'Enter a SecretKey first.';
      try {
        const v = await this.request('The Astrophysical Journal',key);
        return 'Connected · ApJ  ' + (Object.values(v).join(' · ') || 'No metrics returned');
      } catch (e) { return e.message; }
    };
    const m = Zotero.ItemTreeManager;
    if (!m) return;
    for (const [field,label,width] of [
      ['status','Status',110],['review','Refereed',90],
      ['jcr','JCR',93],['cas','CAS Category',152],
      ['small','CAS Subcategory',175],['top','Top',100],
      ['pku','PKU Core',128],['impact','IF',94]
    ]) {
      const def = {pluginID, dataKey:'azJournal'+field, label,hidden:true,
        minWidth:Math.min(width,88),showInColumnPicker:true,columnPickerSubMenu:false,
        zoteroPersist:['width','hidden','sortDirection'],
        dataProvider: item => {
          const saved = this.items.get(this.key(item));
          if (field==='status'||field==='review') return saved?.[field] || '';
          return this.metric(item,field,saved);
        }};
      try {
        const id = m.registerColumn ? await m.registerColumn(def) : (await m.registerColumns([def]))[0];
        if (!id) throw Error('Zotero rejected the column definition');
        this.columns.push(id);
      } catch (e) { Zotero.debug('AstroZotero column registration failed: '+field+' '+e.message); }
    }
  },
  close() {
    this.closed=true;
    delete Zotero.AstroZoteroShortStatus;
    this.waiting.clear();
    for(const token of this.observers.splice(0)) {
      try { Zotero.Prefs.unregisterObserver(token); } catch (_) {}
    }
    delete Zotero.AstroZoteroColumnStatus;
    delete Zotero.AstroZoteroTestJournal;
    const m=Zotero.ItemTreeManager;
    for (const id of this.columns.splice(0)) {
      try { if(m.unregisterColumn) m.unregisterColumn(id); else m.unregisterColumns([id]); } catch (_) {}
    }
  },
  async flush() {
    this.writes=this.writes.catch(()=>{}).then(()=>Zotero.File.putContentsAsync(this.path,
      JSON.stringify({items:[...this.items],journals:[...this.journals]})));
    try { await this.writes; } catch (_) { Zotero.debug('AstroZotero: local journal cache write failed'); }
    this.repaint();
  },
  parse(body) {
    if (Number(body?.code)!==200) throw Error(Number(body?.code)===40002?'Invalid easyScholar key':'easyScholar error '+(Number(body?.code)||''));
    const rank=body.data?.officialRank;
    const raw={...rank?.select,...rank?.all}, values={};
    // easyScholar dataset editions, Dec 2026. Prefer explicit per-field years.
    for (const [field,k,edition] of [['jcr','sci',2025],['impact','sciif',2025],
      ['cas','sciUp',2025],['small','sciUpSmall',2025],['top','sciUpTop',2025],['pku','pku',2023]]) {
      const obj=raw[k];
      let value=obj?.value ?? obj?.rank ?? obj;
      if(Array.isArray(value)) value=value.join(' / ');
      if(value==null || typeof value==='object' || value===false) continue;
      let v=String(value).trim();
      if(!v || /^(?:null|undefined|--?|false)$/i.test(v)) continue;
      if(field==='pku'||field==='top'){
        if(/^(?:0|否|不是|no|非)/i.test(v)) continue;
        v=field==='pku'?'北大核心':'Top';
      }
      const year=String(obj?.year || raw[k+'Year'] || rank?.years?.[k] || '').match(/\b20\d\d\b/)?.[0];
      values[field]=v+(/\b20\d\d\b/.test(v)?'':' ('+(year||edition)+')');
    }
    return values;
  },
  request(name,key,auto=false) {
    // A single queue also covers the preferences test. Avoid logging URLs containing keys.
    const epoch=this.epoch;
    const job=this.queue.then(async()=>{
      const wait=this.next-Date.now();
      if(wait>0) await Zotero.Promise.delay(wait);
      if(this.closed || (auto && (epoch!==this.epoch || !this.enabled() || key!==(Zotero.Prefs.get('extensions.zotnasaads.easyScholarKey',true)||'').trim()))) throw Error('Cancelled');
      this.next=Date.now()+600;
      const url='https://www.easyscholar.cc/open/getPublicationRank?secretKey='+encodeURIComponent(key)+'&publicationName='+encodeURIComponent(name);
      const body=await new Promise((resolve,reject)=>{
        const fail=()=>reject(Error('easyScholar unavailable'));
        try {
          const xhr=new (Zotero.getMainWindow().XMLHttpRequest)({mozAnon:true});
          xhr.open('GET',url,true);
          xhr.timeout=10000;
          xhr.onerror=xhr.ontimeout=xhr.onabort=fail;
          xhr.onload=()=>{
            if(xhr.status!==200) {
              if(xhr.status===429) this.next=Date.now()+3000;
              return reject(Error('easyScholar HTTP '+xhr.status));
            }
            try { resolve(JSON.parse(xhr.responseText)); } catch (_) { fail(); }
          };
          xhr.send();
        } catch (_) { fail(); }
      });
      return this.parse(body);
    });
    this.queue=job.catch(()=>{});
    return job;
  },
  // Match a complete journal name or abbreviation, never a prefix such as "Nature".
  shortName(...sources) {
    const key=s=>String(s||'').normalize('NFKC').toLowerCase()
      .replace(/&amp;/g,'&').replace(/^the\s+/,'').replace(/\band\b/g,'&')
      .replace(/[\s.,:;()'’\u2010-\u2015-]/g,'');
    if(!this.shortNames) {
      const rows=[
        'ApJ|Astrophysical Journal|Astrophys J|Astroph J|Astrophys Journal|Astrophysical J',
        'ApJL|Astrophysical Journal Letters|Astrophys J Lett|Astrophys J Letters|ApJ Lett|ApJ Letters|Astrophysical Journal Letter',
        'ApJS|Astrophysical Journal Supplement Series|Astrophys J Suppl Ser|Astrophys J Suppl|Astrophysical Journal Supplement|ApJ Suppl',
        'AJ|Astronomical Journal|Astron J',
        'MNRAS|Monthly Notices of the Royal Astronomical Society|Monthly Notices of Royal Astronomical Society|Mon Not R Astron Soc|Mon Not Roy Astron Soc|Mon Not R Astr Soc|Mon Not R Astron Soc London|Mon Not Roy Astr Soc|Mon Not R Astron Society|Mon Notices Royal Astron Soc|Mon Not Royal Astron Soc|Mon Not R Astronom Soc',
        'MNRASL|Monthly Notices of the Royal Astronomical Society Letters|Mon Not R Astron Soc Lett|MNRAS Letters',
        'RAA|Research in Astronomy & Astrophysics|Res Astron Astrophys|Res Astron & Astrophys|Research in Astronomy Astrophysics|Res in Astron Astrophys|Res Astr Astrophys',
        'A&A|Astronomy & Astrophysics|Astron Astrophys|Astron & Astrophys|Astronomy Astrophysics|Astr Astrophys|Astr & Astrophys',
        'A&AS|Astronomy & Astrophysics Supplement Series|Astron Astrophys Suppl Ser|Astron & Astrophys Suppl Ser',
        'ARA&A|Annual Review of Astronomy & Astrophysics|Annu Rev Astron Astrophys|Ann Rev Astron & Astrophys|Annu Rev Astron & Astrophys|Ann Rev Astron Astrophys|Annu Rev Astron Astrophysics|Annual Review of Astronomy Astrophysics',
        'A&ARv|Astronomy & Astrophysics Review|Astron Astrophys Rev|Astron & Astrophys Rev',
        'PASP|Publications of the Astronomical Society of the Pacific|Publ Astron Soc Pac|Publ Astron Soc Pacific',
        'PASJ|Publications of the Astronomical Society of Japan|Publ Astron Soc Jpn|Publ Astron Soc Japan',
        'PASA|Publications of the Astronomical Society of Australia|Publ Astron Soc Aust|Publ Astron Soc Australia',
        'JCAP|Journal of Cosmology & Astroparticle Physics|J Cosmol Astropart Phys|J Cosmol & Astropart Phys|J Cosmology Astropart Phys',
        'PRD|Physical Review D|Phys Rev D|Physical Review D Particles Fields Gravitation & Cosmology',
        'PRL|Physical Review Letters|Phys Rev Lett',
        'PRX|Physical Review X|Phys Rev X',
        'RMP|Reviews of Modern Physics|Rev Mod Phys',
        'PhR|Physics Reports|Phys Rep',
        'JHEP|Journal of High Energy Physics|J High Energy Phys',
        'CQG|Classical & Quantum Gravity|Class Quantum Gravity|Class Quantum Grav',
        'ApSS|Astrophysics & Space Science|Astrophys Space Sci',
        'SSRv|Space Science Reviews|Space Sci Rev',
        'NewA|New Astronomy|New Astron',
        'NewAR|New Astronomy Reviews|New Astron Rev',
        'ChJAA|Chinese Journal of Astronomy & Astrophysics|Chin J Astron Astrophys',
        'SCPMA|Science China Physics Mechanics & Astronomy|Sci China Phys Mech Astron|Science China Physics Mechanics Astronomy',
        'CPC|Chinese Physics C|Chin Phys C',
        'RNAAS|Research Notes of the AAS|Research Notes of the American Astronomical Society|Res Notes AAS',
        'JOSS|Journal of Open Source Software|J Open Source Softw',
        'Nature|Natur|Nat',
        'NatAstron|Nature Astronomy|Nat Astron|NatAs',
        'NatPhys|Nature Physics|Nat Phys',
        'NatCommun|Nature Communications|Nat Commun|NatCo',
        'Science|Sci',
        'SciAdv|Science Advances|Sci Adv',
        'PNAS|Proceedings of the National Academy of Sciences|Proc Natl Acad Sci USA|Proceedings of the National Academy of Sciences of the United States of America'
      ];
      this.shortNames=new Map();
      for(const row of rows) {
        const parts=row.split('|');
        for(const name of parts) this.shortNames.set(key(name),parts[0]);
      }
    }
    for(const s of sources) {
      const match=this.shortNames.get(key(s));
      if(match) return match;
    }
    return '';
  },
  normalize(name) {
    const aliases={apj:'The Astrophysical Journal',apjl:'The Astrophysical Journal Letters',
      apjs:'The Astrophysical Journal Supplement Series',mnras:'Monthly Notices of the Royal Astronomical Society',
      'a&a':'Astronomy & Astrophysics',aj:'The Astronomical Journal',raa:'Research in Astronomy and Astrophysics'};
    name=String(name).replace(/&amp;/gi,'&').trim().replace(/\s+/g,' ');
    name=name.replace(/^astronomy and astrophysics$/i,'A&A').replace(/^astrophysical journal( letters| supplement series)?$/i,'The $&').replace(/^astronomical journal$/i,'The Astronomical Journal');
    if(Object.hasOwn(aliases,name.toLowerCase())) name=aliases[name.toLowerCase()];
    return name;
  },
  async lookup(name,auto=false,force=false) {
    const key=(Zotero.Prefs.get('extensions.zotnasaads.easyScholarKey',true)||'').trim();
    name=this.normalize(name);
    const journal=name.toLowerCase();
    if(!key) return {journal,note:'no easyScholar key'};
    const cached=this.journals.get(journal);
    if(!force && (auto?this.hasMetrics(journal):this.fresh(cached)))
      return {journal,note:Object.keys(cached.values).length?'cached':'no metrics'};
    // Manual commands never reuse a startup request or an earlier batch.
    const refresh=()=>this.request(name,key,auto).then(values=>{
        if(!Object.keys(values).length && this.hasMetrics(journal)) return 'no new metrics';
        this.journals.set(journal,{values,time:Date.now()});
        return Object.keys(values).length?'metrics updated':'no metrics';
      }).catch(e=>e.message);
    if(force) return {journal,note:await refresh()};
    if(!this.pending.has(journal)) {
      this.pending.set(journal,refresh().finally(()=>this.pending.delete(journal)));
    }
    return {journal,note:await this.pending.get(journal)};
  }
};
