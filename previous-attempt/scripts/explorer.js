/*

	GHOST CUBE EXPLORER
	-------------------

	The interactive presentation layer, after Stewart Smith’s explorer.js for
	https://iamthecu.be — same idea, same order of business:
	make a cube, give it an entrance, wire up the buttons, then get out of the way.

*/




//  Here we go.

document.addEventListener( 'DOMContentLoaded', function(){

	createCube()
	createControls()
	createButtons()
	createTicker()
	introduceCube()
})




    //////////////
   //          //
  //   Cube   //
 //          //
//////////////


function createCube(){

	//  Tinker with the geometry from the URL, e.g.  ?angle=30&offset=0.2&style=colors&twist=RUF

	var params = new URLSearchParams( location.search )
	if( params.has( 'angle'  )) GHOST.PRESETS.ghost.angle  = +params.get( 'angle' )
	if( params.has( 'offset' )) GHOST.PRESETS.ghost.offset = [ 0, 0, 0 ].map( function(){ return +params.get( 'offset' ) })

	window.cube = new GHOST.GhostCube( document.getElementById( 'container' ))
	if( params.has( 'style' )) cube.setStyle( params.get( 'style' ))
	if( params.has( 'twist' )) cube.twist( params.get( 'twist' ), { duration: 1 })
	if( params.has( 'debug' )) cube.container.classList.add( 'debug-' + params.get( 'debug' ))
	if( params.has( 'labels' )) cube.container.classList.add( 'labels-numbers', 'show-axes' )

	cube.on( 'solved', function(){

		if( window.isDemoing ) return
		alert( 'Solved. Back to a perfect cube.' )
	})
	cube.on( 'interact', function(){

		if( window.isDemoing ) demoStop()
		document.getElementById( 'hint' ).classList.add( 'hide' )
	})

	var help = '\n\n'
		+ '%cGhost Cube Explorer%c\n\n'
		+ 'Hi. I’m (still not) the cube. Like the original Cube Explorer this one\n'
		+ 'is hackable from the console. Some things to try:\n\n'
		+ '  cube.twist( "R U R\' U\'" )\n'
		+ '  cube.twist( "rdRD".repeat( 6 ), { cuber: true })   // Cuber-style notation\n'
		+ '  cube.shuffle()\n'
		+ '  cube.solve()\n'
		+ '  cube.undo()\n'
		+ '  cube.setPreset( "classic" | "ghost" | "mirror" | "fisher" | "axis" )\n'
		+ '  cube.morphTo( 0.5 )\n'
		+ '  cube.setStyle( "silver" | "gold" | "colors" | "glass" )\n'
		+ '  cube.preset = { axis: [1,1,1], angle: 30, offset: [.2,.2,.2] }; cube.buildGeometry()\n'
		+ '  cube.inspect()\n\n'
		+ 'Notation is relative to the hidden 3×3×3 mechanism, not the silver shell.\n'
		+ 'Turn on Labels → Axes to see where R, U and F really are.\n\n'
	console.log( help, 'font-weight:bold;font-size:14px', '' )
}


//  Cube Explorer’s entrance, ported: the cube rises up from below,
//  unspinning as it goes, while every piece flies in from an exploded
//  position — centers first, then edges, then corners.

function introduceCube(){

	var
	DEG  = GHOST.DEG,
	M3   = GHOST.M3,
	ease = GHOST.Easing,
	from = { x: 120, y: 420, z: 20 },
	to   = { x: 24,  y: -36, z: 0 },
	mech = cube.mechanism()

	if( /nointro/.test( location.search )) return

	cube.interactive = false
	cube.viewOffset  = [ 0, cube.unit * 14, 0 ]
	cube.view = M3.flipY( M3.euler( from.x * DEG, from.y * DEG, from.z * DEG ))

	cube.tweens.add({

		duration: 2000,
		easing: ease.quartOut,
		update: function( t ){ cube.viewOffset = [ 0, cube.unit * 14 * ( 1 - t ), 0 ] }
	})
	cube.tweens.add({

		duration: 4000,
		easing: ease.quartOut,
		update: function( t ){

			cube.view = M3.flipY( M3.euler(

				( from.x + ( to.x - from.x ) * t ) * DEG,
				( from.y + ( to.y - from.y ) * t ) * DEG,
				( from.z + ( to.z - from.z ) * t ) * DEG
			))
		},
		complete: function(){

			cube.view = GHOST.DEFAULT_VIEW.slice()
			cube.interactive = true
		}
	})
	cube.pieces.forEach( function( piece ){

		var
		dir = M3.apply( mech.R, piece.home ),
		distance = 9,
		delay = { core: 0, center: rand( 200, 500 ), edge: rand( 800, 1000 ), corner: rand( 1100, 1500 )}[ piece.type ]

		piece.explode = dir.map( function( v ){ return v * distance })
		cube.tweens.add({

			duration: 1000,
			delay: delay,
			easing: ease.quintOut,
			update: function( t ){

				piece.explode = dir.map( function( v ){ return v * distance * ( 1 - t ) })
			}
		})
	})
}
function rand( a, b ){ return a + Math.random() * ( b - a ) }




    //////////////////
   //              //
  //   Controls   //
 //              //
//////////////////


function createControls(){

	document.addEventListener( 'keydown', function( event ){

		if( event.target && event.target.tagName === 'INPUT' && event.target.type !== 'range' ) return

		var
		key  = event.key,
		info = document.getElementById( 'info' ),
		X = [ 1, 0, 0 ], Y = [ 0, 1, 0 ],
		quarter = Math.PI / 2

		if( window.isDemoing && key !== 'i' ) demoStop()


		//  Arrow keys spin the camera rather than the puzzle,
		//  so the shell always sits square on screen.

		if(      key === 'ArrowLeft'  ){ cube.turnView( Y, -quarter ); event.preventDefault() }
		else if( key === 'ArrowRight' ){ cube.turnView( Y,  quarter ); event.preventDefault() }
		else if( key === 'ArrowUp'    ){ cube.turnView( X,  quarter ); event.preventDefault() }
		else if( key === 'ArrowDown'  ){ cube.turnView( X, -quarter ); event.preventDefault() }

		else if( key === 'Escape' ) info.classList.remove( 'show' )
		else if( key === 'i' || key === 'I' ) info.classList.toggle( 'show' )

		else if(( key === 'z' || key === 'Z' ) && ( event.ctrlKey || event.metaKey )){

			cube.undo()
			event.preventDefault()
		}
		else if( !event.ctrlKey && !event.metaKey && !event.altKey && /^[rludfbmesxyzRLUDFBMESXYZ]$/.test( key )){

			if( !cube.interactive ) return
			var letter = key.toUpperCase()
			if( 'XYZ'.includes( letter )) letter = letter.toLowerCase()
			cube.twist( letter + ( event.shiftKey ? '\'' : '' ))
			document.getElementById( 'hint' ).classList.add( 'hide' )
		}
	})

	document.getElementById( 'infoToggle' ).addEventListener( 'click', function(){

		document.getElementById( 'info' ).classList.toggle( 'show' )
	})
	document.querySelector( '#info .closer' ).addEventListener( 'click', function(){

		document.getElementById( 'info' ).classList.remove( 'show' )
	})
}




    /////////////////
   //             //
  //   Buttons   //
 //             //
/////////////////


function createButtons(){

	var container = document.getElementById( 'container' )
	function each( selector, fn ){

		Array.prototype.forEach.call( document.querySelectorAll( selector ), fn )
	}
	function tap( el, fn ){

		el.addEventListener( 'click', function( e ){

			if( window.isDemoing && el.id !== 'actionDemo' ) demoStop()
			fn( e )
		})
	}


	//  Styles: one at a time.

	each( '#styles li', function( li ){

		tap( li, function(){

			each( '#styles li', function( o ){ o.classList.remove( 'selected' ) })
			li.classList.add( 'selected' )
			cube.setStyle( li.dataset.style )
		})
	})


	//  Cubelet highlights: any combination.

	each( '#highlights li', function( li ){

		tap( li, function(){

			li.classList.toggle( 'selected' )
			updateHighlights()
		})
	})


	//  Labels.

	each( '#labels li', function( li ){

		tap( li, function(){

			li.classList.toggle( 'selected' )
			container.classList.toggle( li.dataset.label === 'numbers' ? 'labels-numbers' : 'show-axes', li.classList.contains( 'selected' ))
		})
	})


	//  Shapes and the shapeshift slider.

	var morph = document.getElementById( 'morph' ), morphValue = document.getElementById( 'morphValue' )
	each( '#shapes li', function( li ){

		tap( li, function(){

			each( '#shapes li', function( o ){ o.classList.remove( 'selected' ) })
			li.classList.add( 'selected' )
			cube.setPreset( li.dataset.preset )
		})
	})
	morph.addEventListener( 'input', function(){

		if( window.isDemoing ) demoStop()
		cube.setMorph( morph.value / 100 )
	})
	cube.on( 'morph', function( v ){

		morph.value = Math.round( v * 100 )
		morphValue.textContent = Math.round( v * 100 ) + '%'
	})
	cube.on( 'preset', function( name ){

		each( '#shapes li', function( o ){ o.classList.toggle( 'selected', o.dataset.preset === name ) })
	})


	//  Actions.

	tap( document.getElementById( 'actionShuffle' ), function(){

		if( !cube.interactive ) return
		cube.shuffle( 25 )
		alert( 'Shuffled. Good luck — you’ll need it.' )
	})
	tap( document.getElementById( 'actionUndo'    ), function(){ cube.undo() })
	tap( document.getElementById( 'actionSolve'   ), function(){

		if( cube.history.length ) alert( 'Rewinding ' + cube.history.length + ' moves.' )
		cube.solve()
	})
	tap( document.getElementById( 'actionRealign' ), function(){ cube.realign() })
	tap( document.getElementById( 'actionDemo'    ), function(){

		if( window.isDemoing ) demoStop()
		else demoStart()
	})
}
function updateHighlights(){

	var types = Array.prototype.map.call( document.querySelectorAll( '#highlights li.selected' ), function( li ){ return li.dataset.type })
	cube.pieces.forEach( function( p ){

		p.el.classList.toggle( 'dim', types.length > 0 && types.indexOf( p.type ) < 0 )
	})
}




    ////////////////
   //            //
  //   Ticker   //
 //            //
////////////////


function createTicker(){

	var list = document.getElementById( 'moveList' ), count = document.getElementById( 'moveCount' )
	cube.on( 'history', function( history ){

		var recent = history.slice( -40 )
		list.innerHTML = recent.map( function( m ){ return '<span>' + GHOST.moveToString( m ) + '</span>' }).join( '' )
		count.textContent = history.length + ( history.length === 1 ? ' move' : ' moves' )
	})
}


var alertTimer
function alert( text ){

	var el = document.getElementById( 'alerts' )
	el.querySelector( 'p' ).textContent = text
	el.classList.add( 'show' )
	clearTimeout( alertTimer )
	alertTimer = setTimeout( function(){ el.classList.remove( 'show' ) }, 2600 )
}


//  Cube Explorer typed its captions out one character at a time.
//  So do we.

var captionTimer
function caption( text, mpc ){

	var el = document.getElementById( 'caption' ), i = 0
	clearInterval( captionTimer )
	if( !text ){ el.textContent = ''; return }
	captionTimer = setInterval( function(){

		i ++
		el.innerHTML = text.substr( 0, i ) + '<span style="visibility:hidden">' + text.substr( i ) + '</span>'
		if( i >= text.length ) clearInterval( captionTimer )
	}, mpc || 28 )
}




    //////////////
   //          //
  //   Demo   //
 //          //
//////////////


window.isDemoing = false
var demoToken = 0

function sleep( ms ){ return new Promise( function( r ){ setTimeout( r, ms ) }) }
function whenIdle(){

	return new Promise( function( resolve ){

		(function check(){

			if( !cube.isTwisting()) resolve()
			else requestAnimationFrame( check )
		})()
	})
}
function demoStart(){

	var token = ++ demoToken
	var alive = function(){ return window.isDemoing && token === demoToken }
	window.isDemoing = true
	document.getElementById( 'actionDemo' ).classList.add( 'selected' )
	cube.interactive = false

	;(async function(){

		var styleWas = cube.styleName
		cube.solve( 60 )
		await whenIdle()
		cube.realign( 800 )
		if( cube.presetName !== 'ghost' || cube.morph !== 1 ) await cube.setPreset( 'ghost' )
		if( !alive()) return

		caption( 'Hi. I am the Ghost Cube.' )
		await sleep( 2600 ); if( !alive()) return

		caption( 'I look like a plain silver cube…' )
		cube.twist( 'R', { duration: 900 })
		await whenIdle(); await sleep( 300 ); if( !alive()) return
		caption( '…until you turn me.' )
		cube.twist( 'U F', { duration: 700 })
		await whenIdle(); await sleep( 1200 ); if( !alive()) return

		caption( 'Underneath I’m just a 3×3×3.' )
		setStyleButton( 'colors' )
		await cube.morphTo( 0, 2400 ); if( !alive()) return
		await sleep( 1400 ); if( !alive()) return

		caption( 'But my shell was carved around it\nat a skewed angle.' )
		await cube.morphTo( 1, 2600 ); if( !alive()) return
		await sleep( 1200 ); if( !alive()) return

		caption( 'So every twist shapeshifts.' )
		cube.twist( 'R U R\' U\' F2 L D\' B', { duration: 380 })
		await whenIdle(); await sleep( 800 ); if( !alive()) return

		caption( 'No colors. Just shapes.' )
		setStyleButton( styleWas === 'colors' ? 'silver' : styleWas )
		await sleep( 2200 ); if( !alive()) return

		caption( 'Now you try.' )
		cube.solve( 160 )
		await whenIdle(); await sleep( 1600 )
		if( alive()) demoStop()
	})()
}
function demoStop(){

	if( !window.isDemoing ) return
	window.isDemoing = false
	demoToken ++
	caption( '' )
	cube.interactive = true
	document.getElementById( 'actionDemo' ).classList.remove( 'selected' )
}
function setStyleButton( name ){

	Array.prototype.forEach.call( document.querySelectorAll( '#styles li' ), function( o ){

		o.classList.toggle( 'selected', o.dataset.style === name )
	})
	cube.setStyle( name )
}
