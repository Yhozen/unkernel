import re,sys,statistics as st,math
cur=None;r={}
txt=open(sys.argv[1]).read()
for l in txt.splitlines():
    m=re.match(r'## (\w+) r(\d+)',l)
    if m: cur=(m.group(1),int(m.group(2)));continue
    m=re.search(r'Iterations/Sec\s*:\s*([\d.]+)',l)
    if m: r.setdefault(cur,[]).append(float(m.group(1)))
crc=set(re.findall(r'crcfinal\s*:\s*(\S+)',txt))
R=sorted({k[1] for k in r if ('new',k[1]) in r and ('old',k[1]) in r})
o=[x for i in R for x in r[('old',i)]]; n=[x for i in R for x in r[('new',i)]]
pr=[st.mean(r[('new',i)])/st.mean(r[('old',i)]) for i in R]
t=(st.mean(n)-st.mean(o))/math.sqrt(st.variance(n)/len(n)+st.variance(o)/len(o))
print(f"rounds {len(R)} runs {len(o)}+{len(n)} median new/old {st.median(n)/st.median(o):.4f} paired geo {math.exp(st.mean(map(math.log,pr))):.4f} wins {sum(p>1 for p in pr)}/{len(R)} welch t {t:.2f} crc {crc}")
