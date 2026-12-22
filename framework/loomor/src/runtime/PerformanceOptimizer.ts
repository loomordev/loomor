// Performance Optimizer — Loomor's runtime performance work.
// Bundle splitting, memory management, and DOM optimizations.
//
// STATUS (audit "dead code (~450 lines)", kept intentionally): the current hydration/loading
// core (island-scanner.ts, IslandLoader.ts) does not use these classes. They are still a
// published surface — re-exported from runtime/index.ts and documented in
// docs/internals/runtime-performance-core.md — so deleting the file alone would break the
// barrel AND the docs. If they are ever truly abandoned, remove the export and the doc page
// in the SAME change; do not delete one side only and leave a dangling reference.

/**
 * Island registry for efficient DOM queries
 */
export class IslandRegistry {
  elements: any
  observers: any
  domQueries: any
  loadedModules: any

  constructor() {
    this.elements = new WeakMap();
    this.observers = new Map<any, any>();
    this.domQueries = new Map<any, any>(); // Cache DOM queries
    this.loadedModules = new Map<any, any>(); // Module cache
  }

  /**
   * Register an element with caching
   */
  register(element: any, config: any) {
    this.elements.set(element, config);
    
    // Cache common queries
    const selector = `[data-loomor-island="${config.name}"]`;
    if (!this.domQueries.has(selector)) {
      this.domQueries.set(selector, document.querySelectorAll(selector));
    }
  }

  /**
   * Get cached elements
   */
  getElements(islandName: any) {
    const selector = `[data-loomor-island="${islandName}"]`;
    return this.domQueries.get(selector) || [];
  }

  /**
   * Clear cache when DOM changes
   */
  invalidateCache() {
    this.domQueries.clear();
  }

  /**
   * One IntersectionObserver for every island
   */
  setupLazyObserver(callback: any) {
    if (this.observers.has('lazy')) {
      return this.observers.get('lazy');
    }

    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const config = this.elements.get(entry.target);
          if (config) {
            callback(entry.target, config);
            observer.unobserve(entry.target);
          }
        }
      });
    }, {
      rootMargin: '50px' // Load 50px before visible
    });

    this.observers.set('lazy', observer);
    return observer;
  }

  /**
   * Cleanup observers
   */
  cleanup() {
    this.observers.forEach((observer: any) => observer.disconnect());
    this.observers.clear();
    this.domQueries.clear();
  }
}

/**
 * Lazy module loader for dynamic imports
 */
export class LazyModuleLoader {
  cache: any
  loading: any
  preloaded: any

  constructor() {
    this.cache = new Map<any, any>();
    this.loading = new Map<any, any>(); // Prevent duplicate loads
    this.preloaded = new Set<any>();
  }

  /**
   * Load an island lazily, with caching
   */
  async loadIsland(name: any) {
    // Check cache first
    if (this.cache.has(name)) {
      return this.cache.get(name);
    }

    // Check if already loading
    if (this.loading.has(name)) {
      return this.loading.get(name);
    }

    // Create loading promise
    const loadingPromise = this.doLoadIsland(name);
    this.loading.set(name, loadingPromise);

    try {
      const module = await loadingPromise;
      this.cache.set(name, module);
      return module;
    } finally {
      this.loading.delete(name);
    }
  }

  /**
   * Actual loading logic
   */
  async doLoadIsland(name: any) {
    try {
      // Dynamic import with retry logic
      const module = await this.importWithRetry(`/islands/${name}.js`);
      return module.default || module;
    } catch (error: any) {
      // For development, just return a mock module
      console.warn(`Failed to load island ${name}, using mock:`, error.message);
      return {
        default: () => `<div>Island ${name} not found</div>`
      };
    }
  }

  /**
   * Import with retry logic for network failures
   */
  async importWithRetry(path: any, maxRetries = 3, delay = 1000) {
    for (let i = 0; i < maxRetries; i++) {
      try {
        return await import(path);
      } catch (error: any) {
        if (i === maxRetries - 1) throw error;
        
        // Exponential backoff
        await new Promise(resolve => setTimeout(resolve, delay * Math.pow(2, i)));
      }
    }
  }

  /**
   * Preload Islands based on strategy
   */
  async preloadIslands(islands: any, strategy = 'visible') {
    const preloadPromises = islands.map(async (islandName: any) => {
      if (this.preloaded.has(islandName)) return;
      
      try {
        switch (strategy) {
          case 'immediate':
            await this.loadIsland(islandName);
            break;
          case 'idle':
            if ('requestIdleCallback' in window) {
              return new Promise<void>(resolve => {
                requestIdleCallback(async () => {
                  await this.loadIsland(islandName);
                  resolve();
                });
              });
            }
            break;
          case 'visible':
          default:
            // Will be loaded when visible
            return;
        }
        
        this.preloaded.add(islandName);
      } catch (error: any) {
        console.warn(`Failed to preload island ${islandName}:`, error);
      }
    });

    if (strategy === 'immediate' || strategy === 'idle') {
      await Promise.allSettled(preloadPromises);
    }
  }

  /**
   * Get cache statistics
   */
  getStats() {
    return {
      cached: this.cache.size,
      loading: this.loading.size,
      preloaded: this.preloaded.size
    };
  }

  /**
   * Clear cache
   */
  clearCache() {
    this.cache.clear();
    this.preloaded.clear();
  }
}

/**
 * Memory manager for cleanup and optimization
 */
export class MemoryManager {
  cleanupTasks: any
  memoryThreshold: any
  checkInterval: any
  monitoring: any
  monitoringInterval: any

  constructor() {
    this.cleanupTasks = new Set<any>();
    this.memoryThreshold = 50 * 1024 * 1024; // 50MB threshold
    this.checkInterval = 30000; // Check every 30 seconds
    this.monitoring = false;
  }

  /**
   * Start memory monitoring
   */
  startMonitoring() {
    if (this.monitoring) return;
    
    this.monitoring = true;
    this.monitoringInterval = setInterval(() => {
      this.checkMemoryUsage();
    }, this.checkInterval);

    // Listen for memory pressure events
    if ('memory' in performance) {
      this.setupMemoryPressureListener();
    }
  }

  /**
   * Stop monitoring
   */
  stopMonitoring() {
    this.monitoring = false;
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
    }
  }

  /**
   * Register cleanup task
   */
  registerCleanup(task: any, priority = 'medium') { // priority enum
    this.cleanupTasks.add({
      task,
      priority,
      timestamp: Date.now()
    });
  }

  /**
   * Check memory usage and trigger cleanup if needed
   */
  checkMemoryUsage() {
    if (!('memory' in performance)) return;

    const memInfo = (performance as any).memory;
    const usedMemory = memInfo.usedJSHeapSize;

    if (usedMemory > this.memoryThreshold) {
      console.log(`Memory threshold exceeded (${Math.round(usedMemory / 1024 / 1024)}MB), triggering cleanup`);
      this.performCleanup();
    }
  }

  /**
   * Perform memory cleanup
   */
  performCleanup() {
    // Sort by priority (high first) and age (old first)
    const sortedTasks = Array.from<any>(this.cleanupTasks).sort((a, b) => {
      const priorityOrder: Record<string, number> = { 'high': 3, 'medium': 2, 'low': 1 }; // enum
      if (priorityOrder[a.priority] !== priorityOrder[b.priority]) {
        return priorityOrder[b.priority] - priorityOrder[a.priority];
      }
      return a.timestamp - b.timestamp;
    });

    let cleaned = 0;
    for (const { task, priority } of sortedTasks) {
      try {
        task();
        cleaned++;
        
        // Stop if we've cleaned enough high priority items
        if (priority === 'high' && cleaned >= 5) break;
        if (cleaned >= 10) break; // Max cleanup per cycle
      } catch (error: any) {
        console.warn('Cleanup task failed:', error);
      }
    }

    // Clear completed tasks
    this.cleanupTasks.clear();

    // Force garbage collection if available (development only)
    if (typeof gc === 'function' && process.env.NODE_ENV === 'development') {
      gc();
    }
  }

  /**
   * Setup memory pressure listener (Chrome)
   */
  setupMemoryPressureListener() {
    if ('onmemorywarning' in window) {
      window.addEventListener('memorywarning', () => {
        console.log('Memory pressure detected, performing emergency cleanup');
        this.performCleanup();
      });
    }
  }

  /**
   * Get memory statistics
   */
  getMemoryStats() {
    if (!('memory' in performance)) {
      return { supported: false };
    }

    const memInfo = (performance as any).memory;
    return {
      supported: true,
      usedJSHeapSize: Math.round(memInfo.usedJSHeapSize / 1024 / 1024),
      totalJSHeapSize: Math.round(memInfo.totalJSHeapSize / 1024 / 1024),
      jsHeapSizeLimit: Math.round(memInfo.jsHeapSizeLimit / 1024 / 1024),
      cleanupTasks: this.cleanupTasks.size,
      monitoring: this.monitoring
    };
  }
}

/**
 * Bundle splitter for code splitting
 */
export class BundleSplitter {
  loadedChunks: any

  chunks: any

  constructor() {
    this.chunks = new Map<any, any>();
    this.loadedChunks = new Set<any>();
  }

  /**
   * Register chunk definition
   */
  registerChunk(name: any, dependencies: any[] = []) {
    this.chunks.set(name, {
      name,
      dependencies,
      loaded: false,
      loading: null
    });
  }

  /**
   * Load chunk with dependencies
   */
  async loadChunk(name: any) {
    const chunk = this.chunks.get(name);
    if (!chunk) {
      throw new Error(`Unknown chunk: ${name}`);
    }

    if (chunk.loaded) {
      return true;
    }

    if (chunk.loading) {
      return chunk.loading;
    }

    // Load dependencies first
    chunk.loading = this.loadChunkWithDeps(chunk);
    return chunk.loading;
  }

  /**
   * Load chunk and its dependencies
   */
  async loadChunkWithDeps(chunk: any) {
    // Load dependencies
    const depPromises = chunk.dependencies.map((dep: any) => this.loadChunk(dep));
    await Promise.all(depPromises);

    // Load the chunk itself. A path that 404s must report a failure: marking it loaded
    // let the optimizer claim a bundle the page never received, and every later
    // `loadChunk` short-circuited on that flag instead of retrying.
    try {
      await import(`/chunks/${chunk.name}.js`);
      chunk.loaded = true;
      this.loadedChunks.add(chunk.name);
      chunk.loading = null;
      return true;
    } catch {
      chunk.loading = null;
      return false;
    }
  }

  /**
   * Get loading statistics
   */
  getStats() {
    return {
      totalChunks: this.chunks.size,
      loadedChunks: this.loadedChunks.size,
      pendingChunks: Array.from<any>(this.chunks.values())
        .filter(chunk => chunk.loading !== null).length
    };
  }
}

/**
 * Global Performance Manager
 */
export class PerformanceManager {
  initialized: any

  registry: any
  moduleLoader: any
  memoryManager: any
  bundleSplitter: any
  metrics: any

  constructor() {
    this.registry = new IslandRegistry();
    this.moduleLoader = new LazyModuleLoader();
    this.memoryManager = new MemoryManager();
    this.bundleSplitter = new BundleSplitter();
    this.metrics = new Map<any, any>();
    this.initialized = false;
  }

  /**
   * Initialize performance optimizations
   */
  initialize() {
    if (this.initialized) return;

    this.memoryManager.startMonitoring();
    this.setupPerformanceObserver();
    this.initialized = true;

    console.log('🚀 Loomor Performance Manager initialized');
  }

  /**
   * Setup performance observer
   */
  setupPerformanceObserver() {
    if (!('PerformanceObserver' in window)) return;

    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.recordMetric(entry.name, entry.duration, entry.entryType);
        }
      });

      observer.observe({ entryTypes: ['measure', 'navigation', 'resource'] });
    } catch (error: any) {
      console.warn('Performance observer setup failed:', error);
    }
  }

  /**
   * Record performance metric
   */
  recordMetric(name: any, value: any, type: any) {
    if (!this.metrics.has(name)) {
      this.metrics.set(name, []);
    }
    
    const metrics = this.metrics.get(name);
    metrics.push({ value, type, timestamp: Date.now() });
    
    // Keep only last 100 entries
    if (metrics.length > 100) {
      metrics.splice(0, metrics.length - 100);
    }
  }

  /**
   * Get performance statistics
   */
  getStats() {
    return {
      registry: {
        cachedQueries: this.registry.domQueries.size,
        activeObservers: this.registry.observers.size
      },
      modules: this.moduleLoader.getStats(),
      memory: this.memoryManager.getMemoryStats(),
      bundles: this.bundleSplitter.getStats(),
      metrics: Array.from<any>(this.metrics.keys()).reduce((acc, key) => {
        const values = this.metrics.get(key);
        acc[key] = {
          count: values.length,
          latest: values[values.length - 1]?.value || 0,
          average: values.reduce((sum: any, v: any) => sum + v.value, 0) / values.length
        };
        return acc;
      }, {})
    };
  }

  /**
   * Cleanup everything
   */
  cleanup() {
    this.registry.cleanup();
    this.moduleLoader.clearCache();
    this.memoryManager.stopMonitoring();
    this.metrics.clear();
    this.initialized = false;
  }
}

// Global instance
export const performanceManager = new PerformanceManager();