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

}

export namespace main {
	
	export class GroupMutation {
	    group: profiledb.Group;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new GroupMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.group = this.convertValues(source["group"], profiledb.Group);
	        this.durabilityUncertain = source["durabilityUncertain"];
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
	export class InstalledKernel {
	    kernel: string;
	    tag: string;
	    sha256: string;
	    state: string;
	    error?: string;
	
	    static createFrom(source: any = {}) {
	        return new InstalledKernel(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.sha256 = source["sha256"];
	        this.state = source["state"];
	        this.error = source["error"];
	    }
	}
	export class KernelInstallStatus {
	    id: string;
	    kernel: string;
	    tag: string;
	    state: string;
	    received: number;
	    total: number;
	    error?: string;
	
	    static createFrom(source: any = {}) {
	        return new KernelInstallStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.state = source["state"];
	        this.received = source["received"];
	        this.total = source["total"];
	        this.error = source["error"];
	    }
	}
	export class KernelVersion {
	    kernel: string;
	    tag: string;
	    publishedAt: string;
	    prerelease: boolean;
	    asset: kernels.Asset;
	
	    static createFrom(source: any = {}) {
	        return new KernelVersion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.publishedAt = source["publishedAt"];
	        this.prerelease = source["prerelease"];
	        this.asset = this.convertValues(source["asset"], kernels.Asset);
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
	export class ProfileView {
	    id: string;
	    name: string;
	    groupId: string;
	    family: string;
	    version: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new ProfileView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.groupId = source["groupId"];
	        this.family = source["family"];
	        this.version = source["version"];
	        this.revision = source["revision"];
	    }
	}
	export class ProfileMutation {
	    profile: ProfileView;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProfileMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profile = this.convertValues(source["profile"], ProfileView);
	        this.durabilityUncertain = source["durabilityUncertain"];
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
	export class ProfileProcessView {
	    profileId: string;
	    state: string;
	    pid: number;
	    exitCode: number;
	    startedAt: string;
	    endedAt?: string;
	    detail?: string;
	    cleanupUnconfirmed?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProfileProcessView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profileId = source["profileId"];
	        this.state = source["state"];
	        this.pid = source["pid"];
	        this.exitCode = source["exitCode"];
	        this.startedAt = source["startedAt"];
	        this.endedAt = source["endedAt"];
	        this.detail = source["detail"];
	        this.cleanupUnconfirmed = source["cleanupUnconfirmed"];
	    }
	}
	
	export class SettingsMutation {
	    preferences: settings.Preferences;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new SettingsMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.preferences = this.convertValues(source["preferences"], settings.Preferences);
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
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

export namespace profiledb {
	
	export class Group {
	    id: string;
	    name: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new Group(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.revision = source["revision"];
	    }
	}

}

export namespace settings {
	
	export class Preferences {
	    theme: string;
	    locale: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new Preferences(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.theme = source["theme"];
	        this.locale = source["locale"];
	        this.revision = source["revision"];
	    }
	}

}

