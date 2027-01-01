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
	    prereleaseKnown: boolean;
	    prerelease: boolean;
	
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
	        this.prereleaseKnown = source["prereleaseKnown"];
	        this.prerelease = source["prerelease"];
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
	export class LocalAPIStatus {
	    enabled: boolean;
	    address?: string;
	    readOnly: boolean;
	
	    static createFrom(source: any = {}) {
	        return new LocalAPIStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.enabled = source["enabled"];
	        this.address = source["address"];
	        this.readOnly = source["readOnly"];
	    }
	}
	export class LocalAPIEnabled {
	    status: LocalAPIStatus;
	    token: string;
	
	    static createFrom(source: any = {}) {
	        return new LocalAPIEnabled(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.status = this.convertValues(source["status"], LocalAPIStatus);
	        this.token = source["token"];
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
	
	export class PreviewBackup {
	    id: string;
	    profileId: string;
	    family: string;
	    version: string;
	    kernelDigest: string;
	    revision: number;
	    bytes: number;
	    createdAt: string;
	
	    static createFrom(source: any = {}) {
	        return new PreviewBackup(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.profileId = source["profileId"];
	        this.family = source["family"];
	        this.version = source["version"];
	        this.kernelDigest = source["kernelDigest"];
	        this.revision = source["revision"];
	        this.bytes = source["bytes"];
	        this.createdAt = source["createdAt"];
	    }
	}
	export class PreviewBackupList {
	    backups: PreviewBackup[];
	    unrecognized: number;
	
	    static createFrom(source: any = {}) {
	        return new PreviewBackupList(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.backups = this.convertValues(source["backups"], PreviewBackup);
	        this.unrecognized = source["unrecognized"];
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
	export class PreviewRollbackStage {
	    id: string;
	    backup: PreviewBackup;
	    targetRevision: number;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new PreviewRollbackStage(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.backup = this.convertValues(source["backup"], PreviewBackup);
	        this.targetRevision = source["targetRevision"];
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
	export class ProfileView {
	    id: string;
	    name: string;
	    groupId: string;
	    family: string;
	    version: string;
	    kernelDigest: string;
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
	        this.kernelDigest = source["kernelDigest"];
	        this.revision = source["revision"];
	    }
	}
	export class PreviewVersionReceipt {
	    state: string;
	    before: ProfileView;
	    after: ProfileView;
	    backup: PreviewBackup;
	
	    static createFrom(source: any = {}) {
	        return new PreviewVersionReceipt(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.state = source["state"];
	        this.before = this.convertValues(source["before"], ProfileView);
	        this.after = this.convertValues(source["after"], ProfileView);
	        this.backup = this.convertValues(source["backup"], PreviewBackup);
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
	export class ProfileRecoveryView {
	    profileId: string;
	    state: string;
	
	    static createFrom(source: any = {}) {
	        return new ProfileRecoveryView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profileId = source["profileId"];
	        this.state = source["state"];
	    }
	}
	
	export class ProxyMutation {
	    proxy: proxies.View;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProxyMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.proxy = this.convertValues(source["proxy"], proxies.View);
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

export namespace proxies {
	
	export class View {
	    id: string;
	    name: string;
	    protocol: string;
	    host: string;
	    port: number;
	    remark: string;
	    revision: number;
	    authenticated: boolean;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new View(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.protocol = source["protocol"];
	        this.host = source["host"];
	        this.port = source["port"];
	        this.remark = source["remark"];
	        this.revision = source["revision"];
	        this.authenticated = source["authenticated"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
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

