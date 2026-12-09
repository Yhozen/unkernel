import re,sys,statistics as st
cur=None;d={}
for l in open(sys.argv[1]):
    m=re.match(r'## (\w+) r',l)
    if m: cur=m.group(1);continue
    m=re.match(r'BENCH (\S+)\s+([\d.]+)',l)
    if m: d.setdefault((m.group(1)),{}).setdefault(cur,[]).append(float(m.group(2)))
for k,v in d.items():
    o=st.median(v.get('old',[0]));n=st.median(v.get('new',[0]))
    print(f"{k:10} old {o:7.2f} new {n:7.2f} ns  new/old {n/o if o else 0:.3f}  {v.get('old')} {v.get('new')}")
