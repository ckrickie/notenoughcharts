# Compares NotEnoughCharts indicator output (last bar) with the independent `ta` library / pandas.
import json, sys, numpy as np, pandas as pd, ta
rows = json.load(open(sys.argv[1])); js = json.load(open(sys.argv[2]))
df = pd.DataFrame(rows, columns='d o h l c v'.split()); o,h,l,c,v = df.o,df.h,df.l,df.c,df.v.astype(float)
L = lambda s: float(s.iloc[-1])
hl2=(h+l)/2; hlc3=(h+l+c)/3
ref = {
 'sma.v': L(c.rolling(9).mean()), 'ema.v': L(c.ewm(span=9,adjust=False).mean()),
 'wma.v': L(ta.trend.WMAIndicator(c,9).wma()),
 'smma.v': L(c.ewm(alpha=1/7,adjust=False).mean()),
 'vwma.v': L((c*v).rolling(20).sum()/v.rolling(20).sum()),
 'bb.upper': L(ta.volatility.BollingerBands(c,20,2).bollinger_hband()),
 'bb.lower': L(ta.volatility.BollingerBands(c,20,2).bollinger_lband()),
 'kc.upper': L(ta.volatility.KeltnerChannel(h,l,c,20,10,original_version=False,multiplier=2).keltner_channel_hband()),
 'dc.upper': L(h.rolling(20).max()), 'dc.lower': L(l.rolling(20).min()),
 'psar.v': L(ta.trend.PSARIndicator(h,l,c,0.02,0.2).psar()),
 'ichimoku.conv': L(ta.trend.IchimokuIndicator(h,l,9,26,52).ichimoku_conversion_line()),
 'ichimoku.base': L(ta.trend.IchimokuIndicator(h,l,9,26,52).ichimoku_base_line()),
 'rsi.rsi': L(ta.momentum.RSIIndicator(c,14).rsi()),
 'stoch.k': L(ta.momentum.StochasticOscillator(h,l,c,14,1).stoch()),
 'stoch.d': L(ta.momentum.StochasticOscillator(h,l,c,14,1).stoch().rolling(3).mean()),
 'stochrsi.k': 100*L(ta.momentum.StochRSIIndicator(c,14,3,3).stochrsi_k()),
 'stochrsi.d': 100*L(ta.momentum.StochRSIIndicator(c,14,3,3).stochrsi_d()),
 'macd.macd': L(ta.trend.MACD(c,26,12,9).macd()), 'macd.signal': L(ta.trend.MACD(c,26,12,9).macd_signal()),
 'cci.v': L(ta.trend.CCIIndicator(h,l,c,20).cci()),
 'willr.v': L(ta.momentum.WilliamsRIndicator(h,l,c,14).williams_r()),
 'roc.v': L(ta.momentum.ROCIndicator(c,9).roc()),
 'ao.v': L(ta.momentum.AwesomeOscillatorIndicator(h,l,5,34).awesome_oscillator()),
 'dmi.adx': L(ta.trend.ADXIndicator(h,l,c,14).adx()), 'dmi.plus': L(ta.trend.ADXIndicator(h,l,c,14).adx_pos()), 'dmi.minus': L(ta.trend.ADXIndicator(h,l,c,14).adx_neg()),
 'tsi.v': L(ta.momentum.TSIIndicator(c,25,13).tsi()),
 'ppo.v': L(ta.momentum.PercentagePriceOscillator(c,26,12,9).ppo()),
 'uo.v': L(ta.momentum.UltimateOscillator(h,l,c,7,14,28).ultimate_oscillator()),
 'kst.v': L(ta.trend.KSTIndicator(c,10,15,20,30,10,10,10,15,9).kst()),
 'atr.v': L(ta.volatility.AverageTrueRange(h,l,c,14).average_true_range()),
 'bbpct.v': L(ta.volatility.BollingerBands(c,20,2).bollinger_pband()),
 'bbw.v': L(ta.volatility.BollingerBands(c,20,2).bollinger_wband()),
 'stdev.v': L(c.rolling(20).std(ddof=0)),
 'mass.v': L(ta.trend.MassIndex(h,l,9,25).mass_index()) if False else None,
 'vortex.plus': L(ta.trend.VortexIndicator(h,l,c,14).vortex_indicator_pos()), 'vortex.minus': L(ta.trend.VortexIndicator(h,l,c,14).vortex_indicator_neg()),
 'obv.v': L(ta.volume.OnBalanceVolumeIndicator(c,v).on_balance_volume()),
 'adl.v': L(ta.volume.AccDistIndexIndicator(h,l,c,v).acc_dist_index()),
 'cmf.v': L(ta.volume.ChaikinMoneyFlowIndicator(h,l,c,v,20).chaikin_money_flow()),
 'mfi.v': L(ta.volume.MFIIndicator(h,l,c,v,14).money_flow_index()),
 'efi.v': L(ta.volume.ForceIndexIndicator(c,v,13).force_index()),
 'pvt.v': L(ta.volume.VolumePriceTrendIndicator(c,v).volume_price_trend()),
 'trix.v': None, 'hma.v': None,
 'mom.v': L(c - c.shift(10)),
 'lsma.v': None,
 'bop.v': L((c-o)/(h-l)),
 'dema.v': L(2*c.ewm(span=9,adjust=False).mean()-c.ewm(span=9,adjust=False).mean().ewm(span=9,adjust=False).mean()),
 'chaikinosc.v': None,
 'env.upper': L(c.rolling(20).mean()*1.1),
 'hv.v': L(100*np.log(c/c.shift()).rolling(10).std(ddof=0)*np.sqrt(365)),
 'efi.v2': None,
}
# Independent pandas checks for a few without `ta` equivalents
x = np.log(c); e = x.ewm(span=18,adjust=False).mean().ewm(span=18,adjust=False).mean().ewm(span=18,adjust=False).mean(); ref['trix.v'] = L(10000*e.diff())
def wma(s,n): w=np.arange(1,n+1); return s.rolling(n).apply(lambda a: (a*w).sum()/w.sum(), raw=True)
ref['hma.v'] = L(wma(2*wma(c,4)-wma(c,9),3))
ref['lsma.v'] = L(c.rolling(25).apply(lambda a: np.polyval(np.polyfit(np.arange(25),a,1),24), raw=True))
ad = ta.volume.AccDistIndexIndicator(h,l,c,v).acc_dist_index(); ref['chaikinosc.v'] = L(ad.ewm(span=3,adjust=False).mean()-ad.ewm(span=10,adjust=False).mean())
span=h-l; e1=span.ewm(span=9,adjust=False).mean(); ref['mass.v']=L((e1/e1.ewm(span=9,adjust=False).mean()).rolling(10).sum())
bad=0
for k,rv in ref.items():
    if rv is None or k not in js: continue
    jv = js[k]; rel = abs(jv-rv)/max(abs(rv),1e-9)
    flag = 'OK ' if rel < 1e-3 else ('~  ' if rel < 2e-2 else 'XX ')
    if flag=='XX ': bad+=1
    print(f"{flag}{k:16} ours={jv:14.6f} ref={rv:14.6f} rel={rel:.1e}")
print('mismatches:', bad)

# ---- v0.2 indicators (independent pandas implementations)
ema = lambda s, n: s.ewm(span=n, adjust=False).mean()
hh = c.rolling(14).max(); extra = {
  'ulcer.v': L(np.sqrt((((c - hh) / hh * 100) ** 2).rolling(14).sum() / 14)),
  'rvol.v': L(v / v.rolling(20).mean().shift(1)),
}
x = (h + l + c) / 3; sv = pd.Series(np.where(x.diff() >= 0, v, -v)).iloc[1:]; k = ema(sv, 34) - ema(sv, 55)
extra['klinger.v'] = L(k); extra['klinger.signal'] = L(ema(k, 13))
H = h.rolling(10).max(); Lo = l.rolling(10).min(); ee = lambda s: ema(ema(s, 3), 3); extra['smi.v'] = L(200 * ee(c - (H + Lo) / 2) / ee(H - Lo))
d = pd.to_datetime(df.d); g = df.groupby(d.dt.to_period('W-SUN')).agg(H=('h', 'max'), Lw=('l', 'min'), C=('c', 'last')); pv = g.iloc[-2]; P = (pv.H + pv.Lw + pv.C) / 3
extra['pivots.p'] = P; extra['pivots.r1'] = 2 * P - pv.Lw; extra['pivots.s1'] = 2 * P - pv.H
for k2, rv in extra.items():
    jv = js[k2]; rel = abs(jv - rv) / max(abs(rv), 1e-9); print(f"{'OK ' if rel < 1e-3 else 'XX '}{k2:16} ours={jv:14.6f} ref={rv:14.6f} rel={rel:.1e}")
