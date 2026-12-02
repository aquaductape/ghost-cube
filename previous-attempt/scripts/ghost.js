/*

	GHOST
	-----

	A programmable, shape‑shifting 3×3×3 — Meffert’s Ghost Cube — rendered with
	nothing but HTML elements and CSS 3D transforms.

	This is a ground‑up rewrite inspired by Cuber, the framework behind
	https://iamthecu.be (Stewart Smith, Mark Lundin & Google Creative Lab).
	Cuber builds every cubelet from six identical squares. That can’t work for
	a Ghost Cube, where no two pieces share a shape, so here every piece is a
	real convex polyhedron: a cube shell sliced by the six cutting planes of a
	3×3×3 mechanism that has been rotated and shifted inside it. Each polygon
	face becomes a <div> shaped with clip-path and placed with matrix3d, and
	the browser’s own 3D compositor does the depth sorting.

	Coordinate systems
	  “math” space   x right, y up, z toward the viewer (right handed).
	                 One unit = one cubie. The shell spans [-1.5, 1.5]³.
	  “css” space    x right, y down, z toward the viewer, in pixels.
	                 css = S · math · unit, where S = diag( 1, -1, 1 ).

	Notation (WCA style)
	  R L U D F B      outer layers of the *mechanism* (not the shell!)
	  M E S            slices (M follows L, E follows D, S follows F)
	  x y z            whole puzzle
	  ’ / '            anticlockwise, 2 = half turn, r or Rw = wide

*/




;( function( global ){

'use strict'




    ///////////////
   //           //
  //   Maths   //
 //           //
///////////////


const
add   = ( a, b ) => [ a[0]+b[0], a[1]+b[1], a[2]+b[2] ],
sub   = ( a, b ) => [ a[0]-b[0], a[1]-b[1], a[2]-b[2] ],
scale = ( a, s ) => [ a[0]*s, a[1]*s, a[2]*s ],
dot   = ( a, b ) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2],
cross = ( a, b ) => [ a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0] ],
len   = ( a ) => Math.hypot( a[0], a[1], a[2] ),
norm  = ( a ) => { const l = len( a ) || 1; return [ a[0]/l, a[1]/l, a[2]/l ] },
lerp  = ( a, b, t ) => [ a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t, a[2]+(b[2]-a[2])*t ],
toCss = ( v, u ) => [ v[0]*u, -v[1]*u, v[2]*u ],
clamp = ( x, a, b ) => Math.min( b, Math.max( a, x )),
DEG   = Math.PI / 180


//  3×3 matrices, row major.

const M3 = {

	identity: () => [ 1,0,0, 0,1,0, 0,0,1 ],
	multiply( a, b ){

		const r = new Array( 9 )
		for( let i = 0; i < 3; i ++ ) for( let j = 0; j < 3; j ++ ){

			r[ i*3+j ] = a[ i*3 ]*b[ j ] + a[ i*3+1 ]*b[ 3+j ] + a[ i*3+2 ]*b[ 6+j ]
		}
		return r
	},
	apply: ( m, v ) => [

		m[0]*v[0] + m[1]*v[1] + m[2]*v[2],
		m[3]*v[0] + m[4]*v[1] + m[5]*v[2],
		m[6]*v[0] + m[7]*v[1] + m[8]*v[2]
	],
	transpose: ( m ) => [ m[0],m[3],m[6], m[1],m[4],m[7], m[2],m[5],m[8] ],
	column: ( m, i ) => [ m[i], m[3+i], m[6+i] ],
	axisAngle( axis, angle ){

		const
		[ x, y, z ] = norm( axis ),
		c = Math.cos( angle ), s = Math.sin( angle ), t = 1 - c
		return [

			t*x*x + c,   t*x*y - s*z, t*x*z + s*y,
			t*x*y + s*z, t*y*y + c,   t*y*z - s*x,
			t*x*z - s*y, t*y*z + s*x, t*z*z + c
		]
	},
	euler( x, y, z ){//  Same order as THREE.js ( XYZ ), handy for porting Cuber’s choreography.

		return M3.multiply( M3.multiply(

			M3.axisAngle([ 1, 0, 0 ], x ),
			M3.axisAngle([ 0, 1, 0 ], y )),
			M3.axisAngle([ 0, 0, 1 ], z )
		)
	},


	//  Conjugate by S = diag( 1, -1, 1 ): converts a math-space rotation to css space.

	flipY: ( m ) => [ m[0],-m[1],m[2], -m[3],m[4],-m[5], m[6],-m[7],m[8] ],


	//  Exact integer quarter turns about a mechanism axis.

	quarter( axis, q ){

		q = (( q % 4 ) + 4 ) % 4
		const c = [ 1, 0, -1, 0 ][ q ], s = [ 0, 1, 0, -1 ][ q ]
		if( axis === 0 ) return [ 1,0,0, 0,c,-s, 0,s,c ]
		if( axis === 1 ) return [ c,0,s, 0,1,0, -s,0,c ]
		return [ c,-s,0, s,c,0, 0,0,1 ]
	},
	equals: ( a, b ) => a.every(( v, i ) => Math.abs( v - b[ i ]) < 1e-9 ),
	css( m, t ){//  Row-major 3×3 + translation → CSS matrix3d (column major).

		const f = ( n ) => +n.toFixed( 6 )
		return 'matrix3d('
			+ f(m[0]) +','+ f(m[3]) +','+ f(m[6]) +',0,'
			+ f(m[1]) +','+ f(m[4]) +','+ f(m[7]) +',0,'
			+ f(m[2]) +','+ f(m[5]) +','+ f(m[8]) +',0,'
			+ f(t[0]) +','+ f(t[1]) +','+ f(t[2]) +',1)'
	}
}


//  Quaternions, only so we can slerp the camera nicely.

const Q4 = {

	fromMatrix( m ){

		const tr = m[0] + m[4] + m[8]
		let w, x, y, z
		if( tr > 0 ){

			const s = Math.sqrt( tr + 1 ) * 2
			w = s / 4; x = ( m[7] - m[5] ) / s; y = ( m[2] - m[6] ) / s; z = ( m[3] - m[1] ) / s
		}
		else if( m[0] > m[4] && m[0] > m[8] ){

			const s = Math.sqrt( 1 + m[0] - m[4] - m[8] ) * 2
			w = ( m[7] - m[5] ) / s; x = s / 4; y = ( m[1] + m[3] ) / s; z = ( m[2] + m[6] ) / s
		}
		else if( m[4] > m[8] ){

			const s = Math.sqrt( 1 + m[4] - m[0] - m[8] ) * 2
			w = ( m[2] - m[6] ) / s; x = ( m[1] + m[3] ) / s; y = s / 4; z = ( m[5] + m[7] ) / s
		}
		else {

			const s = Math.sqrt( 1 + m[8] - m[0] - m[4] ) * 2
			w = ( m[3] - m[1] ) / s; x = ( m[2] + m[6] ) / s; y = ( m[5] + m[7] ) / s; z = s / 4
		}
		return [ w, x, y, z ]
	},
	toMatrix([ w, x, y, z ]){

		return [

			1 - 2*(y*y + z*z), 2*(x*y - z*w),     2*(x*z + y*w),
			2*(x*y + z*w),     1 - 2*(x*x + z*z), 2*(y*z - x*w),
			2*(x*z - y*w),     2*(y*z + x*w),     1 - 2*(x*x + y*y)
		]
	},
	slerp( a, b, t ){

		let d = a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]
		if( d < 0 ){ b = b.map( v => -v ); d = -d }
		if( d > 0.9995 ){

			const r = a.map(( v, i ) => v + ( b[ i ] - v ) * t ), l = Math.hypot( ...r )
			return r.map( v => v / l )
		}
		const th = Math.acos( d ), s = Math.sin( th )
		return a.map(( v, i ) => ( Math.sin(( 1 - t ) * th ) * v + Math.sin( t * th ) * b[ i ]) / s )
	}
}


//  Easing equations (Robert Penner’s, as used by TWEEN.js in Cuber).

const Easing = {

	linear:       ( t ) => t,
	quadOut:      ( t ) => t * ( 2 - t ),
	cubicInOut:   ( t ) => t < 0.5 ? 4*t*t*t : 1 - Math.pow( -2*t + 2, 3 ) / 2,
	quartOut:     ( t ) => 1 - Math.pow( 1 - t, 4 ),
	quintOut:     ( t ) => 1 - Math.pow( 1 - t, 5 ),
	backOut:      ( t ) => { const c = 1.4; return 1 + ( c + 1 ) * Math.pow( t - 1, 3 ) + c * Math.pow( t - 1, 2 ) }
}


//  A tiny stand‑in for TWEEN.js.

class Tweens {

	constructor(){ this.list = [] }
	add({ duration = 1000, delay = 0, easing = Easing.quadOut, update, complete }){

		return new Promise(( resolve ) => {

			this.list.push({ start: performance.now() + delay, duration, easing, update, complete, resolve })
		})
	}
	tick( now ){

		if( !this.list.length ) return false
		this.list = this.list.filter(( tw ) => {

			if( now < tw.start ) return true
			const t = clamp(( now - tw.start ) / tw.duration, 0, 1 )
			tw.update && tw.update( tw.easing( t ), t )
			if( t >= 1 ){

				tw.complete && tw.complete()
				tw.resolve()
				return false
			}
			return true
		})
		return true
	}
	clear(){ this.list = [] }
}




    //////////////////////
   //                  //
  //   Polyhedra      //
 //                  //
//////////////////////


const EPS = 1e-7

function newell( vs ){

	const n = [ 0, 0, 0 ]
	for( let i = 0; i < vs.length; i ++ ){

		const a = vs[ i ], b = vs[( i + 1 ) % vs.length ]
		n[0] += ( a[1] - b[1] ) * ( a[2] + b[2] )
		n[1] += ( a[2] - b[2] ) * ( a[0] + b[0] )
		n[2] += ( a[0] - b[0] ) * ( a[1] + b[1] )
	}
	return n
}
function dedupe( pts, cyclic ){

	const out = []
	pts.forEach(( p ) => {

		if( cyclic ){

			if( !out.length || len( sub( p, out[ out.length - 1 ])) > 1e-6 ) out.push( p )
		}
		else if( !out.some(( q ) => len( sub( p, q )) < 1e-6 )) out.push( p )
	})
	if( cyclic && out.length > 1 && len( sub( out[0], out[ out.length - 1 ])) < 1e-6 ) out.pop()
	return out
}


//  Our starting block: the outer shell. Every face is “outer” (a sticker)
//  and remembers which side of the shell it came from.

function shellSolid( h ){

	const faces = []
	;[[ 'R', 0, 1 ], [ 'L', 0, -1 ], [ 'U', 1, 1 ], [ 'D', 1, -1 ], [ 'F', 2, 1 ], [ 'B', 2, -1 ]].forEach(([ side, axis, sign ]) => {

		const
		a = ( axis + 1 ) % 3,
		b = ( axis + 2 ) % 3,
		normal = [ 0, 0, 0 ],
		verts = [[ -1, -1 ], [ 1, -1 ], [ 1, 1 ], [ -1, 1 ]].map(([ i, j ]) => {

			const v = [ 0, 0, 0 ]
			v[ axis ] = sign * h
			v[ a ] = i * h
			v[ b ] = j * h
			return v
		})
		normal[ axis ] = sign
		if( dot( newell( verts ), normal ) < 0 ) verts.reverse()
		faces.push({ verts, normal, outer: true, side })
	})
	return faces
}


//  Keep the part of a convex solid where n·p ≤ k, and cap the wound.

function clipSolid( faces, n, k, cutAxis ){

	const out = [], cap = []
	let hasCoplanar = false

	faces.forEach(( face ) => {

		const vs = face.verts, ds = vs.map(( v ) => dot( n, v ) - k )
		if( ds.every(( d ) => Math.abs( d ) <= EPS )){

			if( dot( face.normal, n ) > 0 ){ out.push( face ); hasCoplanar = true }
			return
		}
		const res = []
		for( let i = 0; i < vs.length; i ++ ){

			const
			j = ( i + 1 ) % vs.length,
			a = vs[ i ], b = vs[ j ], da = ds[ i ], db = ds[ j ]

			if( da <= EPS ){

				res.push( a )
				if( da >= -EPS ) cap.push( a )
			}
			if(( da < -EPS && db > EPS ) || ( da > EPS && db < -EPS )){

				const p = lerp( a, b, da / ( da - db ))
				res.push( p )
				cap.push( p )
			}
		}
		const clean = dedupe( res, true )
		if( clean.length >= 3 && len( newell( clean )) > 1e-8 ) out.push( Object.assign( {}, face, { verts: clean }))
	})
	if( !hasCoplanar && out.length ){

		const pts = dedupe( cap, false )
		if( pts.length >= 3 ){

			const
			g = scale( pts.reduce( add, [ 0, 0, 0 ]), 1 / pts.length ),
			u = norm( Math.abs( n[0] ) < 0.9 ? cross( n, [ 1, 0, 0 ]) : cross( n, [ 0, 1, 0 ])),
			v = cross( n, u )

			pts.sort(( p, q ) => {

				const dp = sub( p, g ), dq = sub( q, g )
				return Math.atan2( dot( dp, v ), dot( dp, u )) - Math.atan2( dot( dq, v ), dot( dq, u ))
			})
			if( len( newell( pts )) > 1e-8 ) out.push({ verts: pts, normal: n, outer: false, cut: cutAxis })
		}
	}
	return out
}
function solidVolume( faces ){

	return faces.reduce(( vol, f ) => vol + dot( f.verts[0], newell( f.verts )) / 6, 0 )
}




    ///////////////////
   //               //
  //   Presets     //
 //               //
///////////////////


//  A shape mod of the 3×3×3 is (almost always) the very same mechanism
//  sitting at a different pose inside the cube‑shaped shell:
//  rotated by `angle` about `axis`, and shifted by `offset`.
//  The Ghost Cube twists the mechanism about the shell’s body diagonal and
//  pushes it along that diagonal, which gives it its distinctive three‑fold
//  (chiral) symmetry around two opposite corners.

const PRESETS = {

	ghost:  { name: 'Ghost',  axis: [ 1, 1, 1 ], angle: 24,  offset: [ 0.16, 0.16, 0.16 ]},
	classic:{ name: '3×3',    axis: [ 0, 1, 0 ], angle: 0,   offset: [ 0, 0, 0 ]},
	mirror: { name: 'Mirror', axis: [ 0, 1, 0 ], angle: 0,   offset: [ 0.38, -0.5, 0.2 ]},
	fisher: { name: 'Fisher', axis: [ 0, 1, 0 ], angle: 45,  offset: [ 0, 0, 0 ]},
	axis:   { name: 'Axis',   axis: [ 1, 1, 1 ], angle: 60,  offset: [ 0, 0, 0 ]}
}


//  Notation tables.  [ axis, layers, base quarter‑turns about +axis ]

const LETTERS = {

	R: [ 0, [  1 ], -1 ], L: [ 0, [ -1 ],  1 ], M: [ 0, [ 0 ],  1 ],
	U: [ 1, [  1 ], -1 ], D: [ 1, [ -1 ],  1 ], E: [ 1, [ 0 ],  1 ],
	F: [ 2, [  1 ], -1 ], B: [ 2, [ -1 ],  1 ], S: [ 2, [ 0 ], -1 ],
	x: [ 0, [ -1, 0, 1 ], -1 ], y: [ 1, [ -1, 0, 1 ], -1 ], z: [ 2, [ -1, 0, 1 ], -1 ]
}
function normalizeQ( q ){

	q = (( q % 4 ) + 4 ) % 4
	return q === 3 ? -1 : q === 0 ? 0 : q
}
function moveToString( m ){

	const key = m.layers.slice().sort().join( ',' )
	for( const letter in LETTERS ){

		const [ axis, layers, base ] = LETTERS[ letter ]
		let wide = false
		if( axis !== m.axis ) continue
		if( layers.slice().sort().join( ',' ) !== key ){

			if( 'RLUDFB'.includes( letter ) && m.layers.length === 2 && m.layers.includes( 0 ) && m.layers.includes( layers[0] )) wide = true
			else continue
		}
		const name = wide ? letter.toLowerCase() : letter
		if( Math.abs( m.q ) === 2 ) return name + '2'
		return m.q === base ? name : name + '\''
	}
	return '?'
}
function parseMoves( text, cuberStyle ){

	const moves = []
	if( Array.isArray( text )) return text
	const re = cuberStyle ? /([UDLRFBMESXYZudlrfbmesxyz])/g : /([UDLRFBMESudlrfbxyz])(w?)(2'?|2’|'|’)?/g
	let match
	while(( match = re.exec( text ))){

		let letter = match[1], wide = false, q
		if( cuberStyle ){

			//  Cuber: UPPERCASE = clockwise, lowercase = anticlockwise.
			const cw = letter === letter.toUpperCase()
			letter = letter.toUpperCase()
			if( 'XYZ'.includes( letter )) letter = letter.toLowerCase()
			const def = LETTERS[ letter ]
			q = cw ? def[2] : -def[2]
			moves.push({ axis: def[0], layers: def[1].slice(), q })
			continue
		}
		if( 'udlrfb'.includes( letter )){ wide = true; letter = letter.toUpperCase() }
		if( match[2] ) wide = true
		const def = LETTERS[ letter ]
		const suffix = match[3] || ''
		q = suffix.startsWith( '2' ) ? 2 : suffix ? -def[2] : def[2]
		const layers = def[1].slice()
		if( wide && 'RLUDFB'.includes( letter )) layers.push( 0 )
		moves.push({ axis: def[0], layers, q })
	}
	return moves
}




    //////////////////
   //              //
  //   Styles     //
 //              //
//////////////////


const SIDE_COLORS = {//  The Hungarian‑flag palette from Cube Explorer.

	F: [ 238, 238, 238 ], U: [ 204, 20, 20 ], R: [ 0, 153, 34 ],
	D: [ 238, 102, 0 ],   L: [ 34, 85, 221 ], B: [ 255, 204, 0 ]
}
function shadeRgb( rgb, s, amb = 0.42, dif = 0.58, spec = 0.35 ){

	const k = amb + dif * s.diffuse
	return 'rgb(' + rgb.map(( c ) => Math.round( clamp( c * k + 255 * spec * s.spec, 0, 255 ))).join( ',' ) + ')'
}
const STYLES = {

	silver: {

		sticker: ( f, s ) => 'hsl(210,7%,' + clamp( 20 + 46 * s.diffuse + 34 * s.spec + 8 * s.rim, 4, 97 ).toFixed( 1 ) + '%)',
		plastic: ( f, s ) => 'hsl(220,8%,' + ( 4 + 13 * s.diffuse + 10 * s.spec ).toFixed( 1 ) + '%)'
	},
	gold: {

		sticker: ( f, s ) => 'hsl(43,' + ( 62 + 10 * s.diffuse ).toFixed( 0 ) + '%,' + clamp( 17 + 40 * s.diffuse + 36 * s.spec, 4, 92 ).toFixed( 1 ) + '%)',
		plastic: ( f, s ) => 'hsl(25,10%,' + ( 4 + 12 * s.diffuse + 8 * s.spec ).toFixed( 1 ) + '%)'
	},
	colors: {

		sticker: ( f, s ) => shadeRgb( SIDE_COLORS[ f.side ], s ),
		plastic: ( f, s ) => 'hsl(220,6%,' + ( 4 + 12 * s.diffuse + 8 * s.spec ).toFixed( 1 ) + '%)'
	},
	glass: {

		sticker: ( f, s ) => 'hsla(200,30%,' + clamp( 55 + 30 * s.diffuse + 20 * s.spec, 0, 98 ).toFixed( 1 ) + '%,0.22)',
		plastic: ( f, s ) => 'hsla(200,60%,' + ( 40 + 30 * s.diffuse ).toFixed( 1 ) + '%,0.10)'
	}
}




    ////////////////
   //            //
  //   Cube     //
 //            //
////////////////


const DEFAULT_VIEW = M3.flipY( M3.euler( 24 * DEG, -36 * DEG, 0 ))


class GhostCube {

	constructor( container, options = {} ){

		this.container  = container
		this.halfSize   = 1.5     //  Shell spans [-1.5, 1.5] in cubie units.
		this.cutDepth   = 0.5     //  Cutting planes sit ±0.5 from the mechanism core.
		this.sticker    = 0.028   //  Plastic border around each sticker, in cubie units.
		this.presetName = options.preset || 'ghost'
		this.preset     = Object.assign( {}, PRESETS[ this.presetName ])
		this.morph      = options.morph !== undefined ? options.morph : 1
		this.view       = DEFAULT_VIEW.slice()
		this.viewOffset = [ 0, 0, 0 ]
		this.twistDuration = 320
		this.styleName  = 'silver'
		this.interactive = true
		this.queue      = []
		this.history    = []
		this.anim       = null
		this.drag       = null
		this.tweens     = new Tweens()
		this.handlers   = {}
		this.dirty      = true
		this.wasSolved  = true
		this.light      = norm([ -0.35, -0.8, 0.55 ])
		this.half       = norm( add( this.light, [ 0, 0, 1 ]))

		this.scene = document.createElement( 'div' )
		this.scene.className = 'scene'
		container.classList.add( 'ghostCube', 'style-silver' )
		container.appendChild( this.scene )

		this.createPieces()
		this.createAxisLabels()
		this.resize()
		this.bindPointer()

		window.addEventListener( 'resize', () => {

			clearTimeout( this._resizeTimer )
			this._resizeTimer = setTimeout(() => this.resize(), 120 )
		})
		this.loop = this.loop.bind( this )
		requestAnimationFrame( this.loop )
	}


	//  Events, nice and simple.

	on( name, fn ){ ( this.handlers[ name ] = this.handlers[ name ] || [] ).push( fn ); return this }
	emit( name, data ){ ( this.handlers[ name ] || [] ).forEach(( fn ) => fn( data )) }




	    //////////////////
	   //   Building   //
	  //////////////////


	createPieces(){

		this.pieces = []
		let index = 0, number = 0
		for( const z of [ 1, 0, -1 ]) for( const y of [ 1, 0, -1 ]) for( const x of [ -1, 0, 1 ]){

			const
			nonZero = ( x !== 0 ) + ( y !== 0 ) + ( z !== 0 ),
			type = [ 'core', 'center', 'edge', 'corner' ][ nonZero ],
			el = document.createElement( 'div' )

			el.className = 'piece ' + type
			this.scene.appendChild( el )
			this.pieces.push({

				index: index ++,
				number: type === 'core' ? 0 : ++ number,
				type,
				home: [ x, y, z ],
				grid: [ x, y, z ],
				rotation: M3.identity(),
				explode: [ 0, 0, 0 ],
				el,
				faces: [],
				faceEls: []
			})
		}
	}
	createAxisLabels(){

		this.axisLabels = []
		;[ 'R', 'L', 'U', 'D', 'F', 'B' ].forEach(( name, i ) => {

			const el = document.createElement( 'div' )
			el.className = 'axisLabel'
			el.innerHTML = '<span>' + name + '</span>'
			this.scene.appendChild( el )
			this.axisLabels.push({ el, axis: i >> 1, sign: i % 2 ? -1 : 1 })
		})
	}


	//  Where is the mechanism right now?

	mechanism(){

		const
		p = this.preset,
		m = this.morph,
		R = M3.axisAngle( p.axis, p.angle * m * DEG ),
		c = scale( p.offset, m )

		return { R, c, axes: [ 0, 1, 2 ].map(( i ) => M3.column( R, i )) }
	}


	//  Slice the shell with this piece’s slab of the mechanism.

	pieceSolid( home, mech ){

		let faces = shellSolid( this.halfSize )
		const d = this.cutDepth
		for( let i = 0; i < 3 && faces.length; i ++ ){

			const a = mech.axes[ i ], ac = dot( a, mech.c ), g = home[ i ]
			if( g <= 0 ) faces = clipSolid( faces, a, ac + ( g === 0 ? d : -d ), i )
			if( g >= 0 && faces.length ) faces = clipSolid( faces, scale( a, -1 ), -( ac + ( g === 0 ? -d : d )), i )
		}
		if( faces.length < 4 || solidVolume( faces ) < 1e-5 ) return []
		return faces
	}


	//  (Re)build every face element. Elements are pooled so we can do this
	//  every frame while shapeshifting between presets.

	buildGeometry(){

		const mech = this.mechanism(), unit = this.unit, inset = this.sticker * unit
		this.mech = mech
		this.pieces.forEach(( piece ) => {

			const solid = this.pieceSolid( piece.home, mech )
			piece.faces = solid.map(( f ) => this.layoutFace( f, unit, inset ))
			piece.el.classList.toggle( 'empty', !solid.length )

			while( piece.faceEls.length < piece.faces.length ){

				const el = document.createElement( 'div' ), st = document.createElement( 'div' ), lb = document.createElement( 'span' )
				el.className = 'face'
				st.className = 'sticker'
				lb.className = 'label'
				el.appendChild( st )
				el.appendChild( lb )
				el.dataset.piece = piece.index
				piece.el.appendChild( el )
				piece.faceEls.push({ el, st, lb, color: '', plastic: '' })
			}
			piece.faceEls.forEach(( fe, i ) => {

				const f = piece.faces[ i ]
				if( !f ){ fe.el.style.display = 'none'; return }
				fe.el.style.display = ''
				fe.el.dataset.face = i
				fe.el.classList.toggle( 'outer', f.outer )
				fe.el.classList.toggle( 'inner', !f.outer )
				fe.el.style.width  = f.width + 'px'
				fe.el.style.height = f.height + 'px'
				fe.el.style.transform = f.transform
				fe.el.style.clipPath = f.clip
				fe.st.style.clipPath = f.stickerClip || 'none'
				fe.st.style.display = f.outer && f.stickerClip ? '' : 'none'
				fe.lb.textContent = f.outer ? piece.number : ''
				fe.lb.style.left = f.labelAt[0] + 'px'
				fe.lb.style.top  = f.labelAt[1] + 'px'
				fe.lb.style.fontSize = clamp( f.labelSize, 6, unit * 0.32 ) + 'px'
				fe.color = fe.plastic = ''
			})
		})
		this.dirty = true
	}


	//  Turn a 3D polygon into a flat <div>: find a 2D frame in its plane,
	//  then hand CSS the matrix3d that puts that frame back into 3D.

	layoutFace( face, unit, inset ){

		const
		verts = face.verts.map(( v ) => toCss( v, unit )).reverse(),//  Mirroring y flips winding; reverse to stay counter‑clockwise.
		n = norm( toCss( face.normal, 1 ))

		let longest = 0, u = [ 1, 0, 0 ]
		verts.forEach(( v, i ) => {

			const e = sub( verts[( i + 1 ) % verts.length ], v ), l = len( e )
			if( l > longest ){ longest = l; u = scale( e, 1 / l ) }
		})
		const
		v = cross( n, u ),
		o = verts[0],
		pts = verts.map(( p ) => [ dot( sub( p, o ), u ), dot( sub( p, o ), v )]),
		minX = Math.min( ...pts.map(( p ) => p[0] )) - 1,
		minY = Math.min( ...pts.map(( p ) => p[1] )) - 1,
		maxX = Math.max( ...pts.map(( p ) => p[0] )) + 1,
		maxY = Math.max( ...pts.map(( p ) => p[1] )) + 1,
		local = pts.map(( p ) => [ p[0] - minX, p[1] - minY ]),
		origin = add( o, add( scale( u, minX ), scale( v, minY ))),
		polygon = ( ps ) => 'polygon(' + ps.map(( p ) => p[0].toFixed( 2 ) + 'px ' + p[1].toFixed( 2 ) + 'px' ).join( ',' ) + ')'

		//  The sticker is the face polygon pulled in a little from every edge.

		let stickerClip = null, labelAt = centroid2( local ), labelSize = 0
		if( face.outer ){

			const ins = insetPolygon( local, inset )
			if( ins ){

				stickerClip = polygon( ins )
				labelAt = centroid2( ins )
				labelSize = Math.sqrt( Math.abs( area2( ins ))) * 0.33
			}
		}
		return {

			outer: face.outer,
			side: face.side,
			normalCss: n,
			normalMath: face.normal,
			centerMath: scale( face.verts.reduce( add, [ 0, 0, 0 ]), 1 / face.verts.length ),
			width: maxX - minX,
			height: maxY - minY,
			transform: M3.css([ u[0], v[0], n[0], u[1], v[1], n[1], u[2], v[2], n[2] ], origin ),
			clip: polygon( local ),
			stickerClip,
			labelAt,
			labelSize
		}
	}


	resize(){

		const
		w = this.container.clientWidth  || window.innerWidth,
		h = this.container.clientHeight || window.innerHeight
		this.unit = Math.max( 40, Math.round( Math.min( w, h * 1.15 ) * 0.135 ))
		this.perspective = this.unit * 22
		this.container.style.perspective = this.perspective + 'px'
		this.buildGeometry()
	}




	    /////////////////
	   //   Drawing   //
	  /////////////////


	pieceRotation( piece, mech = this.mech ){

		let W = M3.multiply( M3.multiply( mech.R, piece.rotation ), M3.transpose( mech.R ))
		if( this.anim && this.anim.members.has( piece )){

			W = M3.multiply( M3.axisAngle( mech.axes[ this.anim.axis ], this.anim.angle ), W )
		}
		return W
	}
	pieceTranslation( piece, W, mech = this.mech ){

		return add( sub( mech.c, M3.apply( W, mech.c )), piece.explode )
	}
	shade( n ){

		return {

			diffuse: Math.max( 0, dot( n, this.light )),
			spec:    Math.pow( Math.max( 0, dot( n, this.half )), 28 ),
			rim:     Math.max( 0, n[2] )
		}
	}
	render(){

		const
		mech  = this.mech,
		unit  = this.unit,
		style = STYLES[ this.styleName ] || STYLES.silver

		this.scene.style.transform = M3.css( this.view, this.viewOffset )
		this.pieces.forEach(( piece ) => {

			if( !piece.faces.length ) return
			const
			W  = this.pieceRotation( piece, mech ),
			t  = this.pieceTranslation( piece, W, mech ),
			Wc = M3.flipY( W ),
			VW = M3.multiply( this.view, Wc ),
			transform = M3.css( Wc, toCss( t, unit ))

			if( piece._transform !== transform ){

				piece.el.style.transform = transform
				piece._transform = transform
			}
			piece.faces.forEach(( f, i ) => {

				const fe = piece.faceEls[ i ], s = this.shade( M3.apply( VW, f.normalCss ))
				if( f.outer ){

					const color = style.sticker( f, s )
					if( color !== fe.color ){ fe.st.style.background = color; fe.color = color }
				}
				const plastic = style.plastic( f, s )
				if( plastic !== fe.plastic ){ fe.el.style.background = plastic; fe.plastic = plastic }
			})
		})


		//  Axis labels are billboards: undo the view rotation so they face us.

		const Vt = M3.transpose( this.view )
		this.axisLabels.forEach(( label ) => {

			const p = add( mech.c, scale( mech.axes[ label.axis ], label.sign * ( this.halfSize + 0.85 )))
			label.el.style.transform = M3.css( Vt, toCss( p, unit ))
		})
	}
	loop( now ){

		if( this.tweens.tick( now )) this.dirty = true
		if( this.anim && this.anim.duration ){

			const t = clamp(( now - this.anim.start ) / this.anim.duration, 0, 1 )
			this.anim.angle = this.anim.from + ( this.anim.to - this.anim.from ) * this.anim.easing( t )
			this.dirty = true
			if( t >= 1 ) this.finishAnim()
		}
		if( !this.anim && !this.drag && this.queue.length ) this.startNext( now )
		if( this.dirty ){

			this.render()
			this.dirty = false
		}
		requestAnimationFrame( this.loop )
	}




	    //////////////////
	   //   Twisting   //
	  //////////////////


	//  Queue up moves.  cube.twist( "R U R' U'" )

	twist( notation, options = {} ){

		const moves = typeof notation === 'string' ? parseMoves( notation, options.cuber ) : [].concat( notation )
		moves.forEach(( m ) => {

			const move = Object.assign({ duration: options.duration }, m )
			if( options.record !== false ) this.history.push( move )
			this.queue.push( move )
		})
		this.emit( 'history', this.history )
		return this
	}
	undo(){

		const m = this.history.pop()
		if( m ){

			this.queue.push({ axis: m.axis, layers: m.layers.slice(), q: -m.q, duration: m.duration })
			this.emit( 'history', this.history )
		}
		return this
	}
	shuffle( count = 25, duration = 110 ){

		const faces = 'RLUDFB'
		let last = -1, prevAxis = -1, out = []
		for( let i = 0; i < count; i ++ ){

			let f
			do { f = Math.floor( Math.random() * 6 ) } while( f === last || ( f >> 1 === prevAxis && Math.random() < 0.7 ))
			prevAxis = f >> 1
			last = f
			out.push( faces[ f ] + [ '', '\'', '2' ][ Math.floor( Math.random() * 3 )])
		}
		this.twist( out.join( ' ' ), { duration })
		return out.join( ' ' )
	}
	solve( duration = 90 ){//  Rewind the history, Cube Explorer style.

		while( this.history.length ){

			const m = this.history.pop()
			this.queue.push({ axis: m.axis, layers: m.layers.slice(), q: -m.q, duration })
		}
		this.emit( 'history', this.history )
		return this
	}
	reset(){

		this.queue = []
		this.history = []
		this.anim = null
		this.drag = null
		this.pieces.forEach(( p ) => {

			p.grid = p.home.slice()
			p.rotation = M3.identity()
		})
		this.dirty = true
		this.emit( 'history', this.history )
		this.checkSolved()
		return this
	}
	isTwisting(){ return !!( this.anim || this.drag || this.queue.length ) }

	startNext( now ){

		const move = this.queue.shift()
		const members = new Set( this.pieces.filter(( p ) => move.layers.includes( p.grid[ move.axis ])))
		const dur = move.duration || this.twistDuration
		this.anim = {

			axis: move.axis, members, move,
			from: 0, to: move.q * Math.PI / 2, angle: 0,
			start: now, duration: dur * ( Math.abs( move.q ) === 2 ? 1.5 : 1 ),
			easing: Easing.cubicInOut
		}
	}
	finishAnim(){

		const { move } = this.anim
		if( move ) this.applyMove( move )
		this.anim = null
		this.dirty = true
	}
	applyMove( move ){

		const Q = M3.quarter( move.axis, move.q )
		this.pieces.forEach(( p ) => {

			if( !move.layers.includes( p.grid[ move.axis ])) return
			p.grid = M3.apply( Q, p.grid ).map( Math.round )
			p.rotation = M3.multiply( Q, p.rotation ).map( Math.round )
		})
		this.emit( 'twist', move )
		this.checkSolved()
	}


	//  Solved means every piece is home with no twist — up to one overall
	//  re‑orientation of the whole puzzle (slice moves carry the core along).

	isSolved(){

		const core = this.pieces.find(( p ) => p.type === 'core' ), O = core.rotation
		return this.pieces.every(( p ) =>

			M3.equals( p.rotation, O ) &&
			M3.apply( O, p.home ).every(( v, i ) => Math.round( v ) === p.grid[ i ])
		)
	}
	checkSolved(){

		const solved = this.isSolved()
		if( solved && !this.wasSolved && !this.queue.length ) this.emit( 'solved' )
		if( !this.queue.length || !solved ) this.wasSolved = solved
	}




	    //////////////////////
	   //   Shapeshifting  //
	  //////////////////////


	setPreset( name, animate = true ){

		const target = PRESETS[ name ]
		if( !target ) return Promise.resolve()
		const
		m0 = this.morph,
		from = { axis: this.preset.axis, angle: this.preset.angle * m0, offset: scale( this.preset.offset, m0 )},
		sameAxis = len( sub( norm( from.axis ), norm( target.axis ))) < 1e-6 || Math.abs( from.angle ) < 1e-9 || target.angle === 0

		this.presetName = name
		if( !animate ){

			this.preset = Object.assign( {}, target )
			this.morph = 1
			this.buildGeometry()
			this.emit( 'preset', name )
			return Promise.resolve()
		}

		//  If both poses rotate about the same axis we can glide straight
		//  across. Otherwise unwind to a plain 3×3 first, then wind up again.

		return this.tweens.add({

			duration: sameAxis ? 1400 : 2000,
			easing: Easing.cubicInOut,
			update: ( t ) => {

				if( sameAxis ){

					const axis = Math.abs( from.angle ) < 1e-9 ? target.axis : from.axis
					this.preset = { axis, angle: from.angle + ( target.angle - from.angle ) * t, offset: lerp( from.offset, target.offset, t )}
				}
				else if( t < 0.5 ){

					const k = 1 - t * 2
					this.preset = { axis: from.axis, angle: from.angle * k, offset: lerp( target.offset, from.offset, k )}
				}
				else {

					this.preset = { axis: target.axis, angle: target.angle * ( t * 2 - 1 ), offset: target.offset.slice()}
				}
				this.morph = 1
				this.buildGeometry()
			},
			complete: () => {

				this.preset = Object.assign( {}, target )
				this.morph = 1
				this.buildGeometry()
				this.emit( 'morph', 1 )
				this.emit( 'preset', name )
			}
		})
	}
	setMorph( value ){

		this.morph = clamp( value, 0, 1 )
		this.buildGeometry()
		this.emit( 'morph', this.morph )
		return this
	}
	morphTo( value, duration = 1500 ){

		const from = this.morph
		return this.tweens.add({

			duration, easing: Easing.cubicInOut,
			update: ( t ) => this.setMorph( from + ( value - from ) * t )
		})
	}
	setStyle( name ){

		this.container.classList.remove( 'style-' + this.styleName )
		this.styleName = STYLES[ name ] ? name : 'silver'
		this.container.classList.add( 'style-' + this.styleName )
		this.pieces.forEach(( p ) => p.faceEls.forEach(( fe ) => { fe.color = fe.plastic = '' }))
		this.dirty = true
		return this
	}




	    ////////////////
	   //   Camera   //
	  ////////////////


	setView( m ){ this.view = m; this.dirty = true }
	rotateView( axis, angle ){

		this.view = M3.multiply( M3.axisAngle( axis, angle ), this.view )
		this.dirty = true
	}
	animateView( target, duration = 900, easing = Easing.quadOut ){

		const a = Q4.fromMatrix( this.view ), b = Q4.fromMatrix( target )
		return this.tweens.add({

			duration, easing,
			update: ( t ) => { this.view = Q4.toMatrix( Q4.slerp( a, b, t )) }
		})
	}
	realign( duration = 1000 ){

		return this.animateView( DEFAULT_VIEW, duration )
	}
	turnView( axis, angle, duration = 450 ){//  Arrow keys.

		return this.animateView( M3.multiply( M3.axisAngle( axis, angle ), this.view ), duration, Easing.cubicInOut )
	}


	//  Math‑space point → screen offset from the container’s center.

	project( p ){

		const
		r = add( M3.apply( this.view, toCss( p, this.unit )), this.viewOffset ),
		f = this.perspective / ( this.perspective - r[2] )
		return [ r[0] * f, r[1] * f ]
	}


	//  Screen point → where it hits a given face, in math space.

	raycast( sx, sy, piece, face ){

		const
		W  = this.pieceRotation( piece ),
		t  = this.pieceTranslation( piece, W ),
		nW = M3.apply( W, face.normalMath ),
		qW = add( M3.apply( W, face.centerMath ), t ),
		nV = M3.apply( this.view, toCss( nW, 1 )),
		qV = add( M3.apply( this.view, toCss( qW, this.unit )), this.viewOffset ),
		E  = [ 0, 0, this.perspective ],
		D  = [ sx, sy, -this.perspective ],
		den = dot( nV, D )

		if( Math.abs( den ) < 1e-9 ) return { point: qW, normal: nW }
		const r = add( E, scale( D, dot( nV, sub( qV, E )) / den ))
		const css = M3.apply( M3.transpose( this.view ), sub( r, this.viewOffset ))
		return { point: [ css[0] / this.unit, -css[1] / this.unit, css[2] / this.unit ], normal: nW }
	}




	    /////////////////
	   //   Pointer   //
	  /////////////////


	bindPointer(){

		const el = this.container
		const local = ( e ) => {

			const r = el.getBoundingClientRect()
			return [ e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2 ]
		}
		el.addEventListener( 'pointerdown', ( e ) => {

			if( e.button > 0 ) return
			const pos = local( e ), faceEl = e.target.closest && e.target.closest( '.face' )
			this.emit( 'interact' )
			el.setPointerCapture( e.pointerId )
			if( faceEl && this.interactive && !this.isTwisting()){

				const piece = this.pieces[ +faceEl.dataset.piece ], face = piece.faces[ +faceEl.dataset.face ]
				const hit = this.raycast( pos[0], pos[1], piece, face )
				this.drag = { mode: 'pending', id: e.pointerId, start: pos, last: pos, piece, hit }
			}
			else this.drag = { mode: 'orbit', id: e.pointerId, start: pos, last: pos, vel: [ 0, 0 ], time: performance.now() }
			el.classList.add( 'dragging' )
		})
		el.addEventListener( 'pointermove', ( e ) => {

			const d = this.drag
			if( !d || d.id !== e.pointerId ) return
			const pos = local( e ), delta = [ pos[0] - d.last[0], pos[1] - d.last[1] ], total = [ pos[0] - d.start[0], pos[1] - d.start[1] ]
			d.last = pos

			if( d.mode === 'orbit' ) this.orbit( delta, d )
			else if( d.mode === 'pending' && Math.hypot( ...total ) > 7 ) this.beginTwistDrag( d, total )
			else if( d.mode === 'twist' ){

				this.anim.angle = ( total[0] * d.screen[0] + total[1] * d.screen[1] ) / d.pxPerRad2
				d.velocity = this.anim.angle - ( d.prevAngle || 0 )
				d.prevAngle = this.anim.angle
				this.dirty = true
			}
		})
		const end = ( e ) => {

			const d = this.drag
			if( !d || d.id !== e.pointerId ) return
			el.classList.remove( 'dragging' )
			if( d.mode === 'twist' ) this.endTwistDrag( d )
			else if( d.mode === 'orbit' ) this.coast( d )
			this.drag = null
		}
		el.addEventListener( 'pointerup', end )
		el.addEventListener( 'pointercancel', end )
		el.addEventListener( 'wheel', ( e ) => {

			e.preventDefault()
			const k = Math.exp( -e.deltaY * 0.0015 )
			this.unit = clamp( Math.round( this.unit * k ), 30, 600 )
			this.perspective = this.unit * 22
			this.container.style.perspective = this.perspective + 'px'
			clearTimeout( this._zoomTimer )
			this._zoomTimer = setTimeout(() => this.buildGeometry(), 0 )
		}, { passive: false })
	}
	orbit( delta, d ){

		const k = 0.0085
		if( delta[0]) this.rotateView([ 0, 1, 0 ],  delta[0] * k )
		if( delta[1]) this.rotateView([ 1, 0, 0 ], -delta[1] * k )
		const now = performance.now(), dt = Math.max( 1, now - d.time )
		d.vel = [ delta[0] / dt, delta[1] / dt ]
		d.time = now
	}
	coast( d ){//  A little inertia after letting go.

		if( performance.now() - d.time > 80 ) return
		let [ vx, vy ] = d.vel
		const step = () => {

			if( this.drag && this.drag.mode === 'orbit' ) return
			vx *= 0.92; vy *= 0.92
			if( Math.hypot( vx, vy ) < 0.01 ) return
			this.rotateView([ 0, 1, 0 ],  vx * 16 * 0.0085 )
			this.rotateView([ 1, 0, 0 ], -vy * 16 * 0.0085 )
			requestAnimationFrame( step )
		}
		requestAnimationFrame( step )
	}


	//  Which layer did they mean? For each of the three mechanism axes, see
	//  which way the grabbed point would travel on screen if we twisted
	//  about it, and pick the axis whose motion best matches the drag.

	beginTwistDrag( d, total ){

		const
		mech = this.mech,
		p = d.hit.point,
		dirLen = Math.hypot( ...total ),
		dir = [ total[0] / dirLen, total[1] / dirLen ],
		s0 = this.project( p ),
		candidates = mech.axes.map(( a, axis ) => {

			const
			v = cross( a, sub( p, mech.c )),
			s1 = this.project( add( p, scale( v, 0.01 ))),
			screen = [( s1[0] - s0[0]) / 0.01, ( s1[1] - s0[1]) / 0.01 ],
			mag = Math.hypot( ...screen )
			return { axis, screen, mag, parallel: Math.abs( dot( a, d.hit.normal )), score: mag > 1 ? Math.abs( dir[0] * screen[0] + dir[1] * screen[1]) / mag : 0 }
		})

		//  Twisting about the axis that pokes straight out of the face we grabbed
		//  is almost never what people mean, so leave that one out.

		const mostParallel = candidates.reduce(( a, b ) => b.parallel > a.parallel ? b : a )
		if( mostParallel.parallel > 0.72 ) mostParallel.score = -1
		const best = candidates.reduce(( a, b ) => b.score > a.score ? b : a )
		if( best.score <= 0 ){ d.mode = 'orbit'; d.vel = [ 0, 0 ]; d.time = performance.now(); return }

		const layer = d.piece.grid[ best.axis ]
		d.mode = 'twist'
		d.axis = best.axis
		d.layers = [ layer ]
		d.screen = best.screen
		d.pxPerRad2 = best.mag * best.mag
		this.anim = {

			axis: best.axis,
			members: new Set( this.pieces.filter(( piece ) => piece.grid[ best.axis ] === layer )),
			angle: ( total[0] * best.screen[0] + total[1] * best.screen[1] ) / d.pxPerRad2,
			move: null,
			duration: 0
		}
		this.dirty = true
	}
	endTwistDrag( d ){

		const angle = this.anim.angle, quarter = Math.PI / 2
		let q = Math.round( angle / quarter )
		const rem = angle - q * quarter

		//  A flick past ~22° in the direction of travel commits the turn.
		if( Math.abs( rem ) > 0.38 && Math.sign( rem ) === Math.sign( d.velocity || rem )) q += Math.sign( rem )

		const qn = normalizeQ( q )
		const move = qn ? { axis: d.axis, layers: d.layers, q: qn } : null
		if( move ){

			this.history.push( move )
			this.emit( 'history', this.history )
		}
		Object.assign( this.anim, {

			from: angle,
			to: q * quarter,
			start: performance.now(),
			duration: clamp( Math.abs( q * quarter - angle ) / quarter * 260, 90, 320 ),
			easing: Easing.quadOut,
			move
		})
	}




	    ///////////////////
	   //   Debugging   //
	  ///////////////////


	inspect(){

		const rows = this.pieces.filter(( p ) => p.faces.length ).map(( p ) => ({

			number: p.number,
			type: p.type,
			home: p.home.join( ',' ),
			now:  p.grid.join( ',' ),
			faces: p.faces.length,
			stickers: p.faces.filter(( f ) => f.outer ).length
		}))
		console.table( rows )
		console.log( 'Solved:', this.isSolved(), '  History:', this.history.map( moveToString ).join( ' ' ))
		return this
	}
}


function centroid2( ps ){

	let a = 0, cx = 0, cy = 0
	for( let i = 0; i < ps.length; i ++ ){

		const p = ps[ i ], q = ps[( i + 1 ) % ps.length ], c = p[0] * q[1] - q[0] * p[1]
		a += c; cx += ( p[0] + q[0] ) * c; cy += ( p[1] + q[1] ) * c
	}
	if( Math.abs( a ) < 1e-9 ) return ps[0].slice()
	return [ cx / ( 3 * a ), cy / ( 3 * a )]
}
function area2( ps ){

	let a = 0
	for( let i = 0; i < ps.length; i ++ ){

		const p = ps[ i ], q = ps[( i + 1 ) % ps.length ]
		a += p[0] * q[1] - q[0] * p[1]
	}
	return a / 2
}


//  Offset a convex polygon inward by d. Returns null if it collapses.

function insetPolygon( ps, d ){

	const n = ps.length, sign = area2( ps ) > 0 ? 1 : -1, lines = []
	for( let i = 0; i < n; i ++ ){

		const p = ps[ i ], q = ps[( i + 1 ) % n ], ex = q[0] - p[0], ey = q[1] - p[1], l = Math.hypot( ex, ey )
		if( l < 1e-6 ) continue
		const nx = -ey / l * sign, ny = ex / l * sign
		lines.push({ p: [ p[0] + nx * d, p[1] + ny * d ], e: [ ex / l, ey / l ]})
	}
	const out = []
	for( let i = 0; i < lines.length; i ++ ){

		const A = lines[( i + lines.length - 1 ) % lines.length ], B = lines[ i ]
		const den = A.e[0] * B.e[1] - A.e[1] * B.e[0]
		if( Math.abs( den ) < 1e-9 ) continue
		const t = (( B.p[0] - A.p[0]) * B.e[1] - ( B.p[1] - A.p[1]) * B.e[0]) / den
		out.push([ A.p[0] + A.e[0] * t, A.p[1] + A.e[1] * t ])
	}
	if( out.length < 3 ) return null
	for( let i = 0; i < out.length; i ++ ){//  Any edge flipped direction? Then it collapsed.

		const a = out[ i ], b = out[( i + 1 ) % out.length ], L = lines[( i ) % lines.length ]
		if(( b[0] - a[0]) * L.e[0] + ( b[1] - a[1]) * L.e[1] < 0 ) return null
	}
	if( Math.abs( area2( out )) < 4 ) return null
	return out
}




global.GHOST = { GhostCube, PRESETS, STYLES, M3, Easing, parseMoves, moveToString, DEFAULT_VIEW, DEG }

})( window )
