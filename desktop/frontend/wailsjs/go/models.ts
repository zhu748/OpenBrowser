export namespace kernels {
	
	export class Asset {
	    id: number;
	    name: string;
	    url: string;
	    size: number;
	    sha256: string;
	    format: string;
	
	    static createFrom(source: any = {}) {
	        return new Asset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.url = source["url"];
	        this.size = source["size"];
	        this.sha256 = source["sha256"];
	        this.format = source["format"];
	    }
	}
	export class Version {
	    kernel: string;
	    tag: string;
	    // Go type: time
	    publishedAt: any;
	    prerelease: boolean;
	    asset: Asset;
	
	    static createFrom(source: any = {}) {
	        return new Version(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.publishedAt = this.convertValues(source["publishedAt"], null);
	        this.prerelease = source["prerelease"];
	        this.asset = this.convertValues(source["asset"], Asset);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

